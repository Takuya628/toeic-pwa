// App shell: routing, settings, sync, Part 5 drill and mark sheet screens.

import { createGitHubClient, GitHubError, sameTarget, formatTarget } from '../logic/github.js';
import { buildDrillSet, buildDrillResult, bankRunway, DEFAULT_DRILL_CONFIG, MAX_REVIEW } from '../logic/drill.js';
import { QuestionTimer, paceDeltaSec, formatPace } from '../logic/timer.js';
import { makeSessionId, toLocalIso } from '../logic/ids.js';
import { buildFinishCommit, flushQueue, pendingCount, discardEntry, retargetEntry, isSending, RETRYABLE } from '../logic/queue.js';
import {
  PRESETS, CHOICES, createMarksheet, markAnswer, toggleUnsure, checkDeadline, enterOvertime,
  finishMarksheet, buildMarksheetResult, recordCheckpoint, noteHidden, remainingSec, elapsedSec,
  isEditable,
} from '../logic/marksheet.js';
import { kv, historyStore, queueStore, commitFinish } from './db.js';
import { syncAll } from './sync.js';
import { DEMO_BANK } from './demo.js';
import { h, append, clear, showModal, closeAllModals, MODAL_CLOSED, toast, mmss, fmtDateTime, wake } from './ui.js';

const DEFAULT_SETTINGS = Object.freeze({
  owner: 'Takuya628',
  repo: 'toeic-data',
  branch: 'main',
  token: '',
  ...DEFAULT_DRILL_CONFIG,
});

const app = document.getElementById('app');
const S = {
  settings: { ...DEFAULT_SETTINGS },
  bank: { items: [], sha: null, errors: [], synced_ms: null },
  keys: {},
  lastSync: null,
  syncError: null, // last sync failure (cache kept)
  syncing: false,
  pending: 0,
  screen: 'home',
  drill: null, // running drill
  ms: null, // running mark sheet { s, key }
  tick: null,
};

// ---------------------------------------------------------------- utilities

/** The destination currently configured in settings. */
function currentTarget() {
  const { owner, repo, branch } = S.settings;
  return { owner, repo, branch: branch || 'main' };
}

function client() {
  const { token } = S.settings;
  const t = currentTarget();
  if (!token || !t.owner || !t.repo) return null;
  return createGitHubClient({ ...t, token });
}

function describeError(e) {
  if (e instanceof GitHubError) {
    if (e.kind === 'public-repo') return 'Public リポジトリです。結果は送信しません（Private にしてください）';
    if (e.kind === 'repo') return 'リポジトリが見つからないかアクセス権がありません（404・PAT の対象リポジトリを確認）';
    if (e.kind === 'branch') return `ブランチ「${S.settings.branch || 'main'}」が見つかりません（404）`;
    if (e.status === 401) return 'PAT が無効か期限切れです（401）';
    if (e.status === 403) return '権限不足またはレート制限です（403）';
    if (e.status === 404) return 'ファイルが見つかりません（404）';
    return e.message;
  }
  return 'ネットワークに接続できません';
}

function stopTick() {
  if (S.tick) clearInterval(S.tick);
  S.tick = null;
}

function setScreen(name, renderFn) {
  stopTick();
  S.screen = name;
  clear(app);
  renderFn();
  window.scrollTo(0, 0);
}

async function loadCache() {
  S.settings = { ...DEFAULT_SETTINGS, ...((await kv.get('settings')) || {}) };
  S.bank = (await kv.get('bank')) || S.bank;
  S.keys = (await kv.get('keys')) || {};
  S.lastSync = (await kv.get('last_sync')) || null;
}

async function historyResults() {
  return (await historyStore.getAll()).map((x) => x.result).filter(Boolean);
}

// ---------------------------------------------------------------- top bar

function renderStatus() {
  const el = document.getElementById('status');
  clear(el);
  const online = navigator.onLine;
  el.append(
    h('span', { class: `chip ${online ? 'ok' : 'warn'}` }, online ? (S.syncing ? '同期中…' : 'オンライン') : 'オフライン'),
  );
  if (S.pending > 0) {
    el.append(
      h(
        'button',
        { type: 'button', class: 'chip badge', title: '未送信の結果を再送', onclick: () => tryFlush({ manual: true }) },
        `未送信 ${S.pending}`,
      ),
    );
  }
}

async function refreshPending() {
  S.pending = await pendingCount(queueStore);
  renderStatus();
}

// ---------------------------------------------------------------- sync / upload

async function tryFlush({ manual = false } = {}) {
  const c = client();
  const r = await flushQueue({ store: queueStore, client: c, online: navigator.onLine });
  await refreshPending();
  // A public destination is a hard block: always tell the user.
  if (r.stopped === 'public-repo') toast('送信先が Public リポジトリのため送信をブロックしました', 5000);
  else if (manual) {
    if (r.stopped === 'no-client') toast('設定で PAT を入力すると送信できます');
    else if (r.stopped === 'offline') toast('オフラインのため後で再送します');
    else if (r.stopped === 'auth') toast('PAT の権限を確認してください（送信停止）');
    else if (r.stopped === 'repo') toast('送信先リポジトリにアクセスできません（設定を確認）');
    else if (r.sent) toast(`${r.sent} 件送信しました`);
    else if (r.failed) toast(`${r.failed} 件送信失敗（履歴画面で詳細）`);
    else if (r.mismatched) toast(`送信先が設定と異なる結果が ${r.mismatched} 件あります（履歴画面で確認）`, 4000);
    else toast('未送信の結果はありません');
  }
  return r;
}

async function trySync({ manual = false } = {}) {
  const c = client();
  if (!c) {
    if (manual) toast('設定で PAT を入力してください');
    return;
  }
  if (!navigator.onLine) {
    if (manual) toast('オフラインです。キャッシュで演習できます');
    return;
  }
  if (S.syncing) return;
  S.syncing = true;
  renderStatus();
  try {
    const rep = await syncAll(c);
    await loadCache();
    S.syncError = null;
    if (manual) {
      toast(
        rep.incomplete
          ? `同期は不完全です（一覧が切り詰められました）: 問題 ${rep.bank} / キー ${rep.keys}`
          : `同期完了: 問題 ${rep.bank} / キー ${rep.keys} / 新着結果 ${rep.newResults}`,
        rep.incomplete ? 5000 : 2600,
      );
    }
  } catch (e) {
    // The cached bank / keys / history are kept as they were.
    S.syncError = describeError(e);
    if (manual) toast(`同期失敗（キャッシュは保持）: ${S.syncError}`, 4000);
  } finally {
    S.syncing = false;
    renderStatus();
    if (S.screen === 'home') renderHome();
  }
}

// ---------------------------------------------------------------- home

async function renderHome() {
  const results = await historyResults();
  const setSize = Number(S.settings.set_size) || 20;
  const preview = buildDrillSet({ bank: S.bank.items, results, setSize, maxReview: MAX_REVIEW, thresholdSec: Number(S.settings.overtime_threshold_sec) });
  const runway = bankRunway({ unseenCount: preview.unseenCount, setSize });
  const activeDrill = await kv.get('active_drill');
  const activeMs = await kv.get('active_marksheet');

  setScreen('home', () => {
    const configured = !!client();
    append(app, 
      !configured
        ? h('div', { class: 'banner info' }, '設定で Private リポジトリと PAT を登録すると問題バンクを同期できます。まずは「デモ」で操作を試せます。')
        : null,
      configured && S.syncError
        ? h('div', { class: 'banner warn' }, `同期エラー: ${S.syncError}（オフライン用キャッシュはそのまま使えます）`)
        : null,
      S.lastSync && S.lastSync.incomplete
        ? h('div', { class: 'banner warn' }, '前回の同期は不完全でした（GitHub が一覧を切り詰めました）。一部の結果・キーが未取得の可能性があります。')
        : null,
      S.bank.items.length && runway.low
        ? h(
            'div',
            { class: 'banner warn' },
            `新規問題の残りが約 ${runway.days} 日分（${preview.unseenCount} 問）です。週次バンク補充の目安: あと ${runway.needed} 問以上追加。`,
          )
        : null,
      activeDrill || activeMs
        ? h(
            'section',
            { class: 'card' },
            h('h2', {}, '中断中のセッション'),
            activeDrill
              ? h('button', { type: 'button', class: 'btn primary block', onclick: () => resumeDrill(activeDrill) },
                  `Part 5 演習を再開（${activeDrill.records.length}/${activeDrill.questions.length}）`)
              : null,
            activeMs
              ? h('button', { type: 'button', class: 'btn primary block', onclick: () => resumeMarksheet(activeMs) },
                  `マークシートを再開（${activeMs.label}）`)
              : null,
          )
        : null,
      h(
        'section',
        { class: 'card' },
        h('h2', {}, 'Part 5 スピード演習'),
        h(
          'p',
          { class: 'muted' },
          `バンク ${S.bank.items.length} 問 / 未出題 ${preview.unseenCount} 問 / 再挑戦候補 ${preview.weakCount} 問`,
        ),
        h(
          'p',
          { class: 'muted small' },
          `1セット ${setSize} 問・目標 ${S.settings.target_sec_per_q} 秒/問・超過 ${S.settings.overtime_threshold_sec} 秒`,
        ),
        h('button', { type: 'button', class: 'btn primary block big', disabled: !S.bank.items.length || !!activeDrill, onclick: () => startDrill(false) },
          S.bank.items.length ? `演習スタート（${Math.min(setSize, S.bank.items.length)} 問）` : 'バンク未同期'),
        h('button', { type: 'button', class: 'btn block', disabled: !!activeDrill, onclick: () => startDrill(true) }, 'デモ問題で試す（送信なし）'),
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', {}, '公式問題集マークシート'),
        h('p', { class: 'muted' }, `正解キー ${Object.keys(S.keys).length} 件`),
        h('button', { type: 'button', class: 'btn primary block big', disabled: !!activeMs, onclick: renderMarksheetSetup }, 'マークシートを開く'),
      ),
      h(
        'section',
        { class: 'card row-buttons' },
        h('button', { type: 'button', class: 'btn', onclick: () => trySync({ manual: true }) }, '今すぐ同期'),
        h('button', { type: 'button', class: 'btn', onclick: renderHistory }, '履歴'),
        h('button', { type: 'button', class: 'btn', onclick: renderSettings }, '設定'),
      ),
      h(
        'p',
        { class: 'muted small center' },
        S.lastSync ? `最終同期 ${fmtDateTime(S.lastSync.ms)}` : '未同期',
        S.bank.errors && S.bank.errors.length ? ` ・ 読み込めなかった行 ${S.bank.errors.length}` : '',
      ),
    );
  });
}

// ---------------------------------------------------------------- Part 5 drill

function drillConfig() {
  return {
    set_size: Math.max(1, Number(S.settings.set_size) || 20),
    target_sec_per_q: Math.max(1, Number(S.settings.target_sec_per_q) || 20),
    overtime_threshold_sec: Math.max(1, Number(S.settings.overtime_threshold_sec) || 30),
  };
}

async function startDrill(demo) {
  const config = drillConfig();
  const bank = demo ? DEMO_BANK : S.bank.items;
  if (!bank.length) return toast('問題バンクが空です');
  const results = demo ? [] : await historyResults();
  const set = buildDrillSet({ bank, results, setSize: config.set_size, maxReview: MAX_REVIEW, thresholdSec: config.overtime_threshold_sec });
  const now = Date.now();
  S.drill = {
    session_id: makeSessionId(now),
    started_ms: now,
    demo,
    config,
    questions: set.items,
    reviewReasons: set.reviewReasons,
    records: [],
    unsure: false,
    timer: new QuestionTimer({ expectHeartbeat: true }),
  };
  await persistDrill();
  renderDrill();
  S.drill.timer.start();
}

async function resumeDrill(saved) {
  S.drill = { ...saved, unsure: false, timer: new QuestionTimer({ expectHeartbeat: true }) };
  if (S.drill.records.length >= S.drill.questions.length) return finishDrill();
  renderDrill();
  S.drill.timer.start();
  S.drill.timer.interrupted = true; // the app was closed mid-question
}

async function persistDrill() {
  // Never re-create the in-progress record while the finish commit runs.
  if (!S.drill || S.drill.demo || S.drill.finishing) return;
  const { timer, finishing, ...plain } = S.drill;
  await kv.set('active_drill', plain);
}

function renderDrill() {
  const d = S.drill;
  setScreen('drill', () => {
    const idx = d.records.length;
    const q = d.questions[idx];
    const pace = h('span', { class: 'pace', id: 'pace' });
    const elapsed = h('span', { class: 'elapsed', id: 'elapsed' });
    const unsureBtn = h(
      'button',
      {
        type: 'button',
        class: `btn unsure ${d.unsure ? 'on' : ''}`,
        'aria-pressed': d.unsure ? 'true' : 'false',
        onclick: () => {
          d.unsure = !d.unsure;
          unsureBtn.classList.toggle('on', d.unsure);
          unsureBtn.setAttribute('aria-pressed', d.unsure ? 'true' : 'false');
        },
      },
      '? 迷った',
    );
    append(app, h('div', { class: 'drill' },
      h(
        'div',
        { class: 'drill-head' },
        h('span', { class: 'progress' }, `${idx + 1} / ${d.questions.length}`),
        pace,
        elapsed,
        h('button', { type: 'button', class: 'btn ghost small', onclick: quitDrill }, '中断'),
      ),
      h('div', { class: 'progress-bar' }, h('div', { style: `width:${(idx / d.questions.length) * 100}%` })),
      d.reviewReasons && d.reviewReasons[q.source_id] ? h('div', { class: 'tag' }, '再挑戦') : null,
      h('p', { class: 'question', lang: 'en' }, q.question),
      h(
        'div',
        { class: 'drill-controls' },
        unsureBtn,
        h(
          'div',
          { class: 'choices' },
          CHOICES.map((c) =>
            h(
              'button',
              { type: 'button', class: 'btn choice', lang: 'en', onclick: (e) => answerDrill(c, e.currentTarget) },
              h('span', { class: 'letter' }, c),
              h('span', { class: 'choice-text' }, q.choices[c]),
            ),
          ),
        ),
      ),
    ));
    updateDrillHud();
    S.tick = setInterval(() => {
      d.timer.heartbeat();
      updateDrillHud();
    }, 500);
  });
}

function updateDrillHud() {
  const d = S.drill;
  if (!d) return;
  const cur = d.timer.elapsedMs() / 1000;
  const delta = paceDeltaSec({
    answeredDurations: d.records.map((r) => r.duration_sec),
    targetSecPerQ: d.config.target_sec_per_q,
    currentElapsedSec: cur,
  });
  const pace = document.getElementById('pace');
  const el = document.getElementById('elapsed');
  if (pace) {
    pace.textContent = formatPace(delta);
    pace.className = `pace ${delta > 0.5 ? 'behind' : 'ahead'}`;
  }
  if (el) el.textContent = `${Math.floor(cur)}秒`;
}

let answering = false;
/** Pending 120 ms "next question / finish" timer of the current drill. */
let drillAdvanceTimer = null;
async function answerDrill(choice, btn) {
  const d = S.drill;
  if (!d || answering) return;
  answering = true;
  btn.classList.add('pressed');
  const { durationSec, interrupted } = d.timer.stop();
  const q = d.questions[d.records.length];
  d.records.push({
    source_id: q.source_id,
    user_choice: choice,
    unsure: d.unsure,
    duration_sec: durationSec,
    interrupted,
    answered_at: toLocalIso(Date.now()),
  });
  d.unsure = false;
  await persistDrill();
  // Pinned to this session: if it was quit / discarded / finished meanwhile,
  // the callback does nothing (quitDrill also clears it on discard).
  const sid = d.session_id;
  clearTimeout(drillAdvanceTimer);
  drillAdvanceTimer = setTimeout(() => {
    drillAdvanceTimer = null;
    answering = false;
    if (!drillLive(d, sid)) return;
    if (d.records.length >= d.questions.length) finishDrill();
    else {
      renderDrill();
      d.timer.start();
    }
  }, 120);
}

/** True while `d` (session `sid`) is still the running, unfinished drill. */
function drillLive(d, sid) {
  return !!d && S.drill === d && d.session_id === sid && !d.finishing;
}

async function quitDrill() {
  const d = S.drill;
  if (!d || d.finishing) return;
  const sid = d.session_id;
  d.timer.pause();
  const v = await showModal({
    title: '演習を中断しますか？',
    body: h('p', {}, `解答済み ${d.records.length} 問`),
    actions: [
      { label: '続ける', value: 'continue', kind: 'primary' },
      d.records.length ? { label: '解答済みだけ記録して終了', value: 'save' } : null,
      { label: '記録せず破棄', value: 'discard', kind: 'danger' },
    ].filter(Boolean),
    dismissValue: 'continue',
  });
  // The drill may have auto-finished (last answer's 120 ms timer) or been
  // replaced while the dialog was open: then this stale choice does nothing.
  if (v === MODAL_CLOSED || !drillLive(d, sid)) return;
  if (v === 'continue') {
    d.timer.resume();
    return;
  }
  if (v === 'save') return finishDrill();
  // Discard: cancel a pending advance / auto-finish of this session first.
  clearTimeout(drillAdvanceTimer);
  drillAdvanceTimer = null;
  answering = false;
  S.drill = null;
  await kv.del('active_drill');
  renderHome();
}

async function finishDrill() {
  const d = S.drill;
  // Run at most once per session (answer timeout + "save" can both land here).
  if (!d || d.finishing) return;
  d.finishing = true;
  // A still-open "中断" confirmation must not outlive the session.
  closeAllModals();
  stopTick();
  const byId = new Map(d.questions.map((q) => [q.source_id, q]));
  const now = Date.now();
  const result = buildDrillResult({
    sessionId: d.session_id,
    startedAt: toLocalIso(d.started_ms),
    finishedAt: toLocalIso(now),
    config: d.config,
    records: d.records.map((r) => ({ ...r, question: byId.get(r.source_id) })),
  });
  if (!d.demo) {
    // Queue + history + removal of the in-progress drill: one transaction.
    try {
      await commitFinish(buildFinishCommit(result, { target: currentTarget(), now, activeKey: 'active_drill' }));
    } catch {
      // Nothing was written: the drill stays resumable from home.
      d.finishing = false;
      S.drill = null;
      toast('結果を保存できませんでした。ホームから再開して終了し直してください', 5000);
      return renderHome();
    }
  }
  S.drill = null;
  if (!d.demo) {
    await refreshPending();
    tryFlush();
  }
  renderDrillReview(result, byId, d.demo);
}

function renderDrillReview(result, byId, demo) {
  const s = result.summary;
  setScreen('review', () => {
    append(app, 
      h(
        'section',
        { class: 'card' },
        h('h2', {}, demo ? 'デモ結果（送信なし）' : '答え合わせ'),
        h(
          'div',
          { class: 'stats' },
          stat('スコア', `${s.correct} / ${s.total}`),
          stat('合計時間', mmss(s.total_active_sec)),
          stat('平均', `${s.total ? (s.total_active_sec / s.total).toFixed(1) : 0}秒`),
          stat('時間超過', `${s.overtime_uninterrupted}`),
          stat('? 迷い', `${s.unsure}`),
          stat('中断あり', `${s.interrupted_count}`),
        ),
        demo ? null : h('p', { class: 'muted small' }, '結果は送信キューに保存済み。オンラインになると自動送信します。'),
      ),
      h(
        'section',
        { class: 'review-list' },
        result.items.map((it, i) => {
          const q = byId.get(it.source_id) || {};
          const mark = it.is_correct ? '○' : '×';
          return h(
            'details',
            { class: `review-item ${it.is_correct ? 'ok' : 'ng'}` },
            h(
              'summary',
              {},
              h('span', { class: 'mark' }, mark),
              h('span', { class: 'rv-no' }, `${i + 1}.`),
              h('span', { class: 'rv-cat' }, it.category || it.source_id),
              h(
                'span',
                { class: 'rv-meta' },
                `${it.user_choice ?? '-'}→${it.correct_choice}`,
                ` ${it.duration_sec}s`,
                it.unsure ? ' ?' : '',
                it.overtime ? ' ⏱' : '',
                it.interrupted ? ' ⏸' : '',
              ),
            ),
            h('p', { class: 'question small', lang: 'en' }, q.question || ''),
            h(
              'ul',
              { class: 'choice-list', lang: 'en' },
              CHOICES.map((c) =>
                h(
                  'li',
                  { class: c === it.correct_choice ? 'correct' : c === it.user_choice ? 'mine' : '' },
                  `(${c}) ${q.choices ? q.choices[c] : ''}`,
                ),
              ),
            ),
            q.one_line_rule ? h('p', { class: 'rule' }, '💡 ', q.one_line_rule) : null,
            q.translation ? h('p', { class: 'translation' }, q.translation) : null,
            q.explanation ? h('details', { class: 'explain' }, h('summary', {}, '解説'), h('p', {}, q.explanation)) : null,
            h('p', { class: 'muted small' }, q.source_label || it.source_id),
          );
        }),
      ),
      h('button', { type: 'button', class: 'btn primary block big', onclick: renderHome }, 'ホームへ'),
    );
  });
}

function stat(label, value) {
  return h('div', { class: 'stat' }, h('div', { class: 'stat-v' }, value), h('div', { class: 'stat-l' }, label));
}

// ---------------------------------------------------------------- mark sheet

function renderMarksheetSetup() {
  setScreen('ms-setup', () => {
    const presetSel = h(
      'select',
      { id: 'preset' },
      Object.values(PRESETS).map((p) => h('option', { value: p.id }, p.label)),
    );
    const keySel = h(
      'select',
      { id: 'key' },
      h('option', { value: '' }, '正解キーなし（記録のみ）'),
      Object.values(S.keys).map((k) => h('option', { value: k.key.test_id }, k.key.label || k.key.test_id)),
    );
    const from = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 200, value: 101 });
    const to = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 200, value: 200 });
    const limit = h('input', { type: 'number', inputmode: 'numeric', min: 0, max: 300, value: 0 });
    const custom = h(
      'div',
      { class: 'custom-range', hidden: true },
      h('label', {}, '開始 Q', from),
      h('label', {}, '終了 Q', to),
      h('label', {}, '制限（分・0 で無制限）', limit),
    );
    presetSel.addEventListener('change', () => {
      custom.hidden = presetSel.value !== 'custom';
    });
    append(app, 
      h(
        'section',
        { class: 'card form' },
        h('h2', {}, 'マークシート設定'),
        h('label', {}, 'プリセット', presetSel),
        custom,
        h('label', {}, '正解キー（keys/）', keySel),
        h('p', { class: 'muted small' }, '開始すると画面消灯を防止します（対応端末のみ）。締切は実時間で判定するため、画面ロック中も時間は進みます。'),
        h(
          'button',
          {
            type: 'button',
            class: 'btn primary block big',
            onclick: () => {
              const presetId = presetSel.value;
              const testId = keySel.value || null;
              const key = testId ? S.keys[testId] : null;
              const opts = { presetId, sessionId: makeSessionId(), now: Date.now(), testId };
              if (presetId === 'custom') {
                Object.assign(opts, { from: Number(from.value), to: Number(to.value), timeLimitSec: Number(limit.value) * 60 });
              }
              const p = PRESETS[presetId];
              opts.label = key ? `${key.key.label || testId} (${p.label})` : p.label;
              let s;
              try {
                s = createMarksheet(opts);
              } catch {
                return toast('問題番号の範囲を確認してください（1〜200）');
              }
              startMarksheet(s);
            },
          },
          '開始',
        ),
        h('button', { type: 'button', class: 'btn block', onclick: renderHome }, '戻る'),
      ),
    );
  });
}

async function startMarksheet(s) {
  S.ms = { s };
  await kv.set('active_marksheet', s);
  wake.acquire();
  renderMarksheetRun();
}

function resumeMarksheet(saved) {
  S.ms = { s: saved };
  noteHidden(saved);
  wake.acquire();
  renderMarksheetRun();
}

function persistMs() {
  if (S.ms && !S.ms.finishing) kv.set('active_marksheet', S.ms.s);
}

function renderMarksheetRun() {
  const s = S.ms.s;
  setScreen('ms-run', () => {
    const timerEl = h('div', { class: 'ms-timer', id: 'ms-timer' });
    const subEl = h('div', { class: 'ms-sub', id: 'ms-sub' });
    const cps = s.checkpoint_defs.length
      ? h(
          'div',
          { class: 'checkpoints' },
          s.checkpoint_defs.map((c) =>
            h('button', { type: 'button', class: 'btn small cp', dataset: { cp: c.id }, onclick: () => tapCheckpoint(c.id) }, c.label),
          ),
        )
      : null;
    const grid = h('div', { class: 'ms-grid', id: 'ms-grid' });
    for (let q = s.from; q <= s.to; q++) {
      grid.append(
        h(
          'div',
          { class: 'ms-row', dataset: { q } },
          h('span', { class: 'qnum' }, q),
          CHOICES.map((c) => h('button', { type: 'button', class: 'bubble', dataset: { q, c }, 'aria-label': `${q} ${c}` }, c)),
          h('button', { type: 'button', class: 'bubble flag', dataset: { q, f: '1' }, 'aria-label': `${q} 迷い` }, '?'),
        ),
      );
    }
    grid.addEventListener('click', onGridTap);
    append(app, 
      h(
        'div',
        { class: 'ms-head' },
        h('div', { class: 'ms-title' }, s.label),
        timerEl,
        subEl,
        cps,
      ),
      grid,
      h('button', { type: 'button', class: 'btn primary block big', onclick: finishMsFlow }, '終了して採点'),
    );
    for (let q = s.from; q <= s.to; q++) paintRow(q);
    paintCheckpoints();
    updateMsHud();
    S.tick = setInterval(updateMsHud, 1000);
  });
}

function paintRow(q) {
  const s = S.ms.s;
  const row = document.querySelector(`.ms-row[data-q="${q}"]`);
  if (!row) return;
  const a = s.answers[q];
  row.classList.toggle('locked', !isEditable(s, q) && s.phase === 'overtime');
  row.classList.toggle('late', !!(a && !a.in_time));
  row.querySelectorAll('.bubble[data-c]').forEach((b) => {
    const on = a && a.choice === b.dataset.c;
    b.classList.toggle('on', !!on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  row.querySelector('.flag').classList.toggle('on', !!s.unsure[q]);
}

function paintCheckpoints() {
  const s = S.ms.s;
  document.querySelectorAll('.cp').forEach((b) => {
    const rec = s.checkpoints.find((c) => c.id === b.dataset.cp);
    const def = s.checkpoint_defs.find((c) => c.id === b.dataset.cp);
    b.classList.toggle('on', !!rec);
    b.textContent = rec ? `${def.label} ✓ ${mmss(rec.elapsed_sec)}（目安 ${mmss(def.target_sec)}）` : def.label;
  });
}

async function onGridTap(e) {
  const b = e.target.closest('.bubble');
  if (!b || !S.ms) return;
  const s = S.ms.s;
  const q = Number(b.dataset.q);
  if (b.dataset.f) {
    toggleUnsure(s, q);
  } else {
    const r = markAnswer(s, q, b.dataset.c, Date.now());
    if (r === 'deadline') {
      persistMs();
      return deadlineFlow();
    }
    if (r === 'locked') toast('延長モードでは制限時間内の解答は変更できません');
  }
  paintRow(q);
  updateMsHud();
  persistMs();
}

function tapCheckpoint(id) {
  recordCheckpoint(S.ms.s, id, Date.now());
  paintCheckpoints();
  persistMs();
}

let deadlineOpen = false;
function updateMsHud() {
  if (!S.ms) return;
  const s = S.ms.s;
  const now = Date.now();
  if (checkDeadline(s, now)) persistMs();
  if (s.phase === 'deadline') deadlineFlow();
  const timerEl = document.getElementById('ms-timer');
  const subEl = document.getElementById('ms-sub');
  if (!timerEl) return;
  const answered = Object.keys(s.answers).length;
  const total = s.to - s.from + 1;
  if (s.phase === 'overtime' || s.phase === 'deadline') {
    timerEl.textContent = `延長 +${mmss((now - s.deadline_ms) / 1000)}`;
    timerEl.className = 'ms-timer over';
    subEl.textContent = `制限内 ${s.snapshot.answered.length} / ${total} ・ 延長で解答 ${answered - s.snapshot.answered.length} / ${s.snapshot.blank.length}`;
  } else {
    const rem = remainingSec(s, now);
    timerEl.textContent = rem == null ? `経過 ${mmss(elapsedSec(s, now))}` : `残り ${mmss(rem)}`;
    timerEl.className = `ms-timer ${rem != null && rem < 300 ? 'soon' : ''}`;
    subEl.textContent = `経過 ${mmss(elapsedSec(s, now))} ・ 解答 ${answered} / ${total}`;
  }
}

async function deadlineFlow() {
  if (deadlineOpen || !S.ms || S.ms.finishing) return;
  const ms = S.ms;
  const s = ms.s;
  if (s.phase !== 'deadline') return;
  deadlineOpen = true;
  // e.g. an open "終了して採点しますか？" dialog: the deadline dialog replaces it.
  closeAllModals();
  const total = s.to - s.from + 1;
  const v = await showModal({
    title: `時間です（${s.time_limit_sec >= 60 ? `${Math.round(s.time_limit_sec / 60)}分` : `${s.time_limit_sec}秒`}）`,
    body: h(
      'p',
      {},
      `制限時間内の解答 ${s.snapshot.answered.length} / ${total} 問を確定しました（未回答 ${s.snapshot.blank.length} 問）。`,
    ),
    actions: [
      s.snapshot.blank.length ? { label: '延長モードで未回答を解く', value: 'over', kind: 'primary' } : null,
      { label: '終了して採点', value: 'finish' },
    ].filter(Boolean),
  });
  deadlineOpen = false;
  if (S.ms !== ms || ms.finishing || v === MODAL_CLOSED) return;
  if (v === 'over') {
    enterOvertime(s, Date.now());
    persistMs();
    for (let q = s.from; q <= s.to; q++) paintRow(q);
    updateMsHud();
  } else {
    finishMs();
  }
}

async function finishMsFlow() {
  const ms = S.ms;
  if (!ms || ms.finishing) return;
  const s = ms.s;
  const total = s.to - s.from + 1;
  const blanks = total - Object.keys(s.answers).length;
  const v = await showModal({
    title: '終了して採点しますか？',
    body: h('p', {}, blanks ? `未回答が ${blanks} 問あります。` : 'すべて解答済みです。'),
    actions: [
      { label: '終了して採点', value: 'yes', kind: 'primary' },
      { label: '続ける', value: 'no' },
    ],
    dismissValue: 'no',
  });
  // The dialog may have been closed by the deadline, or the session finished meanwhile.
  if (v === 'yes' && S.ms === ms && !ms.finishing) finishMs();
}

async function finishMs() {
  const ms = S.ms;
  // Run at most once per session.
  if (!ms || ms.finishing) return;
  ms.finishing = true;
  closeAllModals();
  stopTick();
  const s = ms.s;
  const now = Date.now();
  finishMarksheet(s, now);
  const keyRec = s.test_id ? S.keys[s.test_id] : null;
  const result = buildMarksheetResult(s, keyRec ? keyRec.key : null);
  await wake.release();
  // Queue + history + removal of the in-progress sheet: one transaction.
  try {
    await commitFinish(buildFinishCommit(result, { target: currentTarget(), now, activeKey: 'active_marksheet' }));
  } catch {
    // Nothing was written: the stored in-progress sheet can be resumed and finished again.
    S.ms = null;
    toast('結果を保存できませんでした。ホームから再開して終了し直してください', 5000);
    return renderHome();
  }
  S.ms = null;
  await refreshPending();
  tryFlush();
  renderMarksheetResult(result);
}

function renderMarksheetResult(result) {
  const s = result.summary;
  const hasKey = s.correct_in_time != null;
  const pct = (n) => (s.total_questions ? Math.round((n / s.total_questions) * 100) : 0);
  const parts = {};
  for (const it of result.items) {
    const p = (parts[it.part] ||= { total: 0, inTime: 0, withOver: 0 });
    p.total++;
    if (it.is_correct && it.in_time) p.inTime++;
    if (it.is_correct) p.withOver++;
  }
  setScreen('ms-result', () => {
    append(app, 
      h(
        'section',
        { class: 'card' },
        h('h2', {}, result.label),
        h(
          'div',
          { class: 'stats' },
          hasKey ? stat('制限内正答', `${s.correct_in_time} / ${s.total_questions}（${pct(s.correct_in_time)}%）`) : null,
          hasKey ? stat('延長込み正答', `${s.correct_with_overtime} / ${s.total_questions}`) : null,
          stat('制限内解答', `${s.answered_in_time}`),
          stat('締切時未回答', `${s.blank_at_deadline}`),
          stat('延長で解答', `${s.answered_overtime}`),
          stat('? 迷い', `${s.unsure_count}`),
        ),
        hasKey ? null : h('p', { class: 'muted small' }, '正解キーなしで記録しました。'),
        h('p', { class: 'muted small' }, '結果は送信キューに保存済みです。'),
      ),
      result.checkpoints.length
        ? h(
            'section',
            { class: 'card' },
            h('h3', {}, 'チェックポイント'),
            h(
              'table',
              { class: 'table' },
              h('tr', {}, h('th', {}, '区間'), h('th', {}, '実績'), h('th', {}, '目安'), h('th', {}, '差')),
              result.checkpoints.map((c) =>
                h(
                  'tr',
                  {},
                  h('td', {}, c.label),
                  h('td', {}, mmss(c.elapsed_sec)),
                  h('td', {}, mmss(c.target_sec)),
                  h('td', { class: c.elapsed_sec > c.target_sec ? 'behind' : 'ahead' },
                    `${c.elapsed_sec > c.target_sec ? '+' : '-'}${mmss(Math.abs(c.elapsed_sec - c.target_sec))}`),
                ),
              ),
            ),
          )
        : null,
      hasKey
        ? h(
            'section',
            { class: 'card' },
            h('h3', {}, 'パート別'),
            h(
              'table',
              { class: 'table' },
              h('tr', {}, h('th', {}, 'Part'), h('th', {}, '制限内'), h('th', {}, '延長込み')),
              Object.entries(parts).map(([p, v]) =>
                h('tr', {}, h('td', {}, p), h('td', {}, `${v.inTime}/${v.total}`), h('td', {}, `${v.withOver}/${v.total}`)),
              ),
            ),
            h('h3', {}, '誤答・未回答'),
            h(
              'div',
              { class: 'miss-grid' },
              result.items
                .filter((it) => it.correct_choice && !it.is_correct)
                .map((it) =>
                  h('span', { class: `miss ${it.user_choice ? 'ng' : 'blank'}` }, `${it.q_num}: ${it.user_choice ?? '—'}→${it.correct_choice}${it.unsure ? '?' : ''}`),
                ),
            ),
          )
        : null,
      h('button', { type: 'button', class: 'btn primary block big', onclick: renderHome }, 'ホームへ'),
    );
  });
}

// ---------------------------------------------------------------- settings

function renderSettings() {
  setScreen('settings', () => {
    const st = S.settings;
    const field = (label, input, note) => h('label', {}, label, input, note ? h('span', { class: 'muted small' }, note) : null);
    const owner = h('input', { type: 'text', value: st.owner, autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
    const repo = h('input', { type: 'text', value: st.repo, autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
    const branch = h('input', { type: 'text', value: st.branch, autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
    const token = h('input', {
      type: 'password',
      value: '',
      placeholder: st.token ? '保存済み（変更する場合のみ入力）' : 'github_pat_...',
      autocapitalize: 'off',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const setSize = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 100, value: st.set_size });
    const target = h('input', { type: 'number', inputmode: 'numeric', min: 5, max: 120, value: st.target_sec_per_q });
    const over = h('input', { type: 'number', inputmode: 'numeric', min: 5, max: 300, value: st.overtime_threshold_sec });
    const out = h('p', { class: 'muted small', id: 'conn-out', 'aria-live': 'polite' });

    const collect = () => ({
      ...st,
      owner: owner.value.trim() || DEFAULT_SETTINGS.owner,
      repo: repo.value.trim() || DEFAULT_SETTINGS.repo,
      branch: branch.value.trim() || 'main',
      token: token.value.trim() || st.token,
      set_size: Math.max(1, Math.min(100, Number(setSize.value) || 20)),
      target_sec_per_q: Math.max(5, Math.min(120, Number(target.value) || 20)),
      overtime_threshold_sec: Math.max(5, Math.min(300, Number(over.value) || 30)),
    });
    const save = async () => {
      S.settings = collect();
      await kv.set('settings', S.settings);
      token.value = '';
      token.placeholder = S.settings.token ? '保存済み（変更する場合のみ入力）' : 'github_pat_...';
    };

    append(app, 
      h(
        'section',
        { class: 'card form' },
        h('h2', {}, 'GitHub 同期'),
        field('Owner', owner),
        field('Repository', repo),
        field('Branch', branch),
        field('Fine-grained PAT', token, 'この端末の IndexedDB にのみ保存。権限は toeic-data の Contents: Read and write だけにしてください。'),
        h(
          'div',
          { class: 'row-buttons' },
          h('button', {
            type: 'button',
            class: 'btn',
            onclick: async () => {
              await save();
              const c = client();
              if (!c) return (out.textContent = 'PAT を入力してください');
              out.textContent = '接続中…';
              try {
                const info = await c.testConnection();
                if (!info.private) {
                  out.textContent = `NG: ${info.full_name} は Public リポジトリです。結果の送信はブロックされます。Private にしてください。`;
                  out.className = 'small error';
                  return;
                }
                await c.getBranch();
                out.textContent = `OK: ${info.full_name}@${c.target.branch}（Private${info.can_push === false ? '・書き込み権限なし' : ''}）`;
                out.className = 'muted small';
              } catch (e) {
                out.textContent = `NG: ${describeError(e)}`;
                out.className = 'small error';
              }
            },
          }, '接続テスト'),
          h('button', {
            type: 'button',
            class: 'btn',
            onclick: async () => {
              await save();
              await trySync({ manual: true });
              await tryFlush();
            },
          }, '手動同期'),
        ),
        out,
      ),
      h(
        'section',
        { class: 'card form' },
        h('h2', {}, 'Part 5 既定値'),
        field('1セットの問題数', setSize),
        field('目標秒数 / 問', target),
        field('時間超過の閾値（秒）', over),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn primary block big',
          onclick: async () => {
            await save();
            toast('保存しました');
            renderHome();
          },
        },
        '保存してホームへ',
      ),
      h(
        'section',
        { class: 'card' },
        h('button', {
          type: 'button',
          class: 'btn danger block',
          onclick: async () => {
            const v = await showModal({
              title: 'PAT をこの端末から削除しますか？',
              actions: [{ label: '削除', value: 'yes', kind: 'danger' }, { label: 'キャンセル', value: 'no' }],
              dismissValue: 'no',
            });
            if (v !== 'yes') return;
            S.settings = { ...S.settings, token: '' };
            await kv.set('settings', S.settings);
            toast('PAT を削除しました');
            renderSettings();
          },
        }, 'PAT を削除'),
      ),
    );
  });
}

// ---------------------------------------------------------------- history

/** Explicit user decision: send an entry pinned to another repo to the current one. */
const SENDING_MSG = 'この結果は送信処理中のため変更できません。送信完了後にもう一度お試しください';

/** Latest stored state of a queue entry is `sending` (being uploaded). */
async function entryBusy(path) {
  if (isSending(path)) return true;
  const cur = await queueStore.get(path);
  return !!cur && cur.status === 'sending';
}

async function retargetFlow(e) {
  if (await entryBusy(e.path)) return toast(SENDING_MSG, 4000);
  const t = currentTarget();
  const v = await showModal({
    title: '送信先を変更しますか？',
    body: h('p', {}, `${formatTarget(e.target)} 向けの結果を ${formatTarget(t)} に送信します（Private リポジトリのみ送信されます）。`),
    actions: [{ label: '変更する', value: 'yes', kind: 'primary' }, { label: 'キャンセル', value: 'no' }],
    dismissValue: 'no',
  });
  if (v !== 'yes') return;
  // Re-checked atomically in storage: refused while the entry is `sending`.
  const r = await retargetEntry(queueStore, e.path, t);
  if (!r.ok) toast(r.reason === 'sending' ? SENDING_MSG : 'この結果は変更できませんでした（状態が変わりました）', 4000);
  await refreshPending();
  renderHistory();
}

/** Explicit user decision: drop an unsent result from the queue. */
async function discardFlow(e) {
  if (await entryBusy(e.path)) return toast(SENDING_MSG, 4000);
  const v = await showModal({
    title: 'この未送信結果を破棄しますか？',
    body: h('p', {}, `${e.path}（送信先: ${formatTarget(e.target)}）は送信されません。端末内の履歴は残ります。`),
    actions: [{ label: '破棄', value: 'yes', kind: 'danger' }, { label: 'キャンセル', value: 'no' }],
    dismissValue: 'no',
  });
  if (v !== 'yes') return;
  const r = await discardEntry(queueStore, e.path);
  if (!r.ok) toast(r.reason === 'sending' ? SENDING_MSG : 'この結果は破棄できませんでした（状態が変わりました）', 4000);
  await refreshPending();
  renderHistory();
}

async function renderHistory() {
  const hist = (await historyStore.getAll()).filter((x) => x.result);
  hist.sort((a, b) => String(b.result.started_at).localeCompare(String(a.result.started_at)));
  const queue = (await queueStore.getAll()).filter((e) => e.status !== 'sent');
  setScreen('history', () => {
    append(app, 
      queue.length
        ? h(
            'section',
            { class: 'card' },
            h('h2', {}, `未送信 ${queue.length} 件`),
            h(
              'ul',
              { class: 'plain' },
              queue.map((e) => {
                const mismatch = RETRYABLE.has(e.status) && !sameTarget(e.target, currentTarget());
                return h(
                  'li',
                  {},
                  h('code', {}, e.path.replace('results/', '')),
                  ` — ${mismatch ? '送信先不一致（送信保留）' : e.status}`,
                  h('div', { class: 'muted small' }, `送信先: ${formatTarget(e.target)}`),
                  e.last_error ? h('div', { class: 'muted small' }, e.last_error) : null,
                  mismatch
                    ? h(
                        'div',
                        { class: 'row-buttons' },
                        h('button', { type: 'button', class: 'btn small', onclick: () => retargetFlow(e) }, '現在の送信先に変更'),
                        h('button', { type: 'button', class: 'btn danger small', onclick: () => discardFlow(e) }, '破棄'),
                      )
                    : null,
                );
              }),
            ),
            h('button', { type: 'button', class: 'btn primary block', onclick: async () => { await tryFlush({ manual: true }); renderHistory(); } }, '再送する'),
          )
        : null,
      h(
        'section',
        { class: 'card' },
        h('h2', {}, '履歴'),
        hist.length
          ? h(
              'ul',
              { class: 'plain history' },
              hist.slice(0, 200).map(({ result: r, local }) => {
                const s = r.summary || {};
                const score =
                  r.mode === 'part5_drill'
                    ? `${s.correct}/${s.total}・${mmss(s.total_active_sec || 0)}`
                    : s.correct_in_time != null
                      ? `制限内 ${s.correct_in_time}/${s.total_questions}・延長込み ${s.correct_with_overtime}`
                      : `解答 ${s.answered_in_time}/${s.total_questions}`;
                return h(
                  'li',
                  {},
                  h('span', { class: 'muted small' }, String(r.started_at).slice(0, 16).replace('T', ' ')),
                  ' ',
                  h('strong', {}, r.mode === 'part5_drill' ? 'Part 5' : r.label || 'マークシート'),
                  ' ',
                  score,
                  local ? h('span', { class: 'muted small' }, '（この端末）') : null,
                );
              }),
            )
          : h('p', { class: 'muted' }, 'まだ履歴がありません'),
      ),
      h('button', { type: 'button', class: 'btn block', onclick: renderHome }, '戻る'),
    );
  });
}

// ---------------------------------------------------------------- lifecycle

function onHidden() {
  if (S.drill) {
    S.drill.timer.pause();
    persistDrill();
  }
  if (S.ms) {
    noteHidden(S.ms.s);
    persistMs();
  }
}

function onVisible() {
  if (S.drill) S.drill.timer.resume();
  if (S.ms) {
    wake.reacquireIfWanted();
    updateMsHud();
  }
  tryFlush();
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  // Relative URL: works under https://<user>.github.io/toeic-pwa/ (scope = ./)
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

async function boot() {
  registerSW();
  try {
    await loadCache();
  } catch {
    toast('この端末ではデータを保存できません（プライベートブラウズ等）', 5000);
  }
  document.getElementById('home-link').addEventListener('click', (e) => {
    e.preventDefault();
    if (S.drill || S.ms) return toast('演習中です。中断/終了ボタンを使ってください');
    renderHome();
  });
  window.addEventListener('online', () => {
    renderStatus();
    tryFlush();
    trySync();
  });
  window.addEventListener('offline', renderStatus);
  document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? onHidden() : onVisible()));
  window.addEventListener('pagehide', onHidden);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) onVisible();
  });
  await refreshPending().catch(() => {});
  await renderHome();
  if (client() && navigator.onLine) {
    await tryFlush();
    trySync();
  }
}

boot();
