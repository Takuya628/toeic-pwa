import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDrillSet, buildDrillResult, bankRunway, seededRandom, historyStats, weaknessOf } from '../src/logic/drill.js';
import { resultPath, makeSessionId, toLocalIso } from '../src/logic/ids.js';

const mkBank = (n) =>
  Array.from({ length: n }, (_, i) => ({
    source_id: `b:${String(i + 1).padStart(3, '0')}`,
    question: 'x',
    choices: { A: '1', B: '2', C: '3', D: '4' },
    correct_choice: 'A',
  }));

const drillResult = (items, day = '2026-12-01') => ({
  schema_version: 1,
  mode: 'part5_drill',
  started_at: `${day}T10:00:00+09:00`,
  items: items.map((it, i) => ({
    is_correct: true,
    unsure: false,
    overtime: false,
    interrupted: false,
    duration_sec: 10,
    answered_at: `${day}T10:00:${String(i).padStart(2, '0')}+09:00`,
    ...it,
  })),
});

test('new questions first when there is no history; no duplicates', () => {
  const bank = mkBank(50);
  const s = buildDrillSet({ bank, setSize: 20, rand: seededRandom(1) });
  assert.equal(s.items.length, 20);
  assert.equal(new Set(s.items.map((q) => q.source_id)).size, 20);
  assert.deepEqual(s.counts, { review: 0, fresh: 20, backfill: 0 });
  // fresh picks follow bank order (first 20), order is shuffled
  assert.deepEqual(
    s.items.map((q) => q.source_id).sort(),
    bank.slice(0, 20).map((q) => q.source_id),
  );
});

test('mixes at most 5 weak (wrong / ? / uninterrupted overtime) questions', () => {
  const bank = mkBank(40);
  const hist = [
    drillResult([
      { source_id: 'b:001', is_correct: false },
      { source_id: 'b:002', unsure: true },
      { source_id: 'b:003', overtime: true },
      { source_id: 'b:004', overtime: false, interrupted: true, duration_sec: 300 }, // interrupted: not weak
      { source_id: 'b:005', is_correct: false },
      { source_id: 'b:006', is_correct: false },
      { source_id: 'b:007', unsure: true },
      { source_id: 'b:008' }, // correct
      { source_id: 'gone:1', is_correct: false }, // no longer in bank
    ]),
  ];
  const s = buildDrillSet({ bank, results: hist, setSize: 20, rand: seededRandom(7) });
  const ids = s.items.map((q) => q.source_id);
  assert.equal(ids.length, 20);
  assert.equal(new Set(ids).size, 20);
  assert.equal(s.counts.review, 5);
  assert.equal(s.weakCount, 6);
  // wrong answers rank first, then unsure
  assert.deepEqual(s.reviewIds.slice(0, 3).sort(), ['b:001', 'b:005', 'b:006']);
  assert.ok(!ids.includes('b:004'));
  assert.ok(!ids.includes('b:008'));
  assert.ok(!ids.includes('gone:1'));
  assert.equal(s.counts.fresh, 15);
  assert.ok(ids.includes('b:009'));
});

test('latest attempt decides weakness (a later clean correct clears it)', () => {
  const bank = mkBank(10);
  const hist = [
    drillResult([{ source_id: 'b:001', is_correct: false }], '2026-12-01'),
    drillResult([{ source_id: 'b:001', is_correct: true }], '2026-12-02'),
    drillResult([{ source_id: 'b:002', is_correct: true }], '2026-12-01'),
    drillResult([{ source_id: 'b:002', is_correct: false }], '2026-12-03'),
  ];
  const st = historyStats(hist);
  assert.equal(st.get('b:001').attempts, 2);
  const s = buildDrillSet({ bank, results: hist, setSize: 5, rand: seededRandom(2) });
  assert.deepEqual(s.reviewIds, ['b:002']);
});

test('overtime is recomputed from duration when the flag is absent', () => {
  assert.equal(weaknessOf({ is_correct: true, duration_sec: 45, interrupted: false }, 30), 'overtime');
  assert.equal(weaknessOf({ is_correct: true, duration_sec: 45, interrupted: true }, 30), null);
});

test('backfills from least recently attempted when bank is nearly exhausted', () => {
  const bank = mkBank(8);
  const hist = [
    drillResult([{ source_id: 'b:001' }, { source_id: 'b:002' }], '2026-12-05'),
    drillResult([{ source_id: 'b:003' }, { source_id: 'b:004' }], '2026-12-01'),
  ];
  const s = buildDrillSet({ bank, results: hist, setSize: 6, rand: seededRandom(3) });
  const ids = s.items.map((q) => q.source_id);
  assert.equal(new Set(ids).size, 6);
  assert.deepEqual(s.counts, { review: 0, fresh: 4, backfill: 2 });
  assert.ok(ids.includes('b:003') && ids.includes('b:004'));
});

test('set never exceeds the bank and dedupes duplicate bank entries', () => {
  const bank = [...mkBank(3), mkBank(1)[0]];
  const s = buildDrillSet({ bank, setSize: 20 });
  assert.equal(s.items.length, 3);
});

test('bank runway warns when fewer than 3 days of new questions remain', () => {
  assert.deepEqual(bankRunway({ unseenCount: 59, setSize: 20 }), { days: 2, low: true, needed: 1 });
  assert.equal(bankRunway({ unseenCount: 60, setSize: 20 }).low, false);
});

test('buildDrillResult computes schema-v1 summary', () => {
  const bank = mkBank(3);
  const r = buildDrillResult({
    sessionId: '20261208-171500-ab12',
    startedAt: '2026-12-08T17:15:00+09:00',
    finishedAt: '2026-12-08T17:16:30+09:00',
    config: { set_size: 3 },
    records: [
      { question: bank[0], user_choice: 'A', unsure: false, duration_sec: 12.34, interrupted: false, answered_at: 't1' },
      { question: bank[1], user_choice: 'C', unsure: true, duration_sec: 40, interrupted: false, answered_at: 't2' },
      { question: bank[2], user_choice: 'A', unsure: false, duration_sec: 90, interrupted: true, answered_at: 't3' },
    ],
  });
  assert.equal(r.mode, 'part5_drill');
  assert.deepEqual(r.config, { set_size: 3, target_sec_per_q: 20, overtime_threshold_sec: 30 });
  assert.deepEqual(r.summary, {
    total: 3, correct: 2, wrong: 1, unsure: 1, overtime_uninterrupted: 1, interrupted_count: 1, total_active_sec: 142.3,
  });
  assert.equal(r.items[0].duration_sec, 12.3);
  assert.equal(r.items[1].overtime, true);
  assert.equal(r.items[2].overtime, false);
  assert.equal(resultPath(r), 'results/2026-12-08-20261208-171500-ab12.json');
});

test('ids: session id format and local ISO offset', () => {
  const id = makeSessionId(new Date(2026, 11, 8, 17, 15, 0), seededRandom(5));
  assert.match(id, /^20261208-171500-[0-9a-z]{4}$/);
  assert.match(toLocalIso(new Date(2026, 11, 8, 17, 15, 0)), /^2026-12-08T17:15:00[+-]\d{2}:\d{2}$/);
  assert.throws(() => resultPath({ started_at: 'bad', session_id: 'x' }));
  assert.throws(() => resultPath({ started_at: '2026-12-08T00:00:00+09:00', session_id: '../x' }));
});
