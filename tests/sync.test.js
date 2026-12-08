import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubClient } from '../src/logic/github.js';
import { syncRepo, BANK_PATH } from '../src/logic/repo-sync.js';
import { mockGitHub, ONE_MB } from './helpers/mock-github.js';

const TOKEN = 'github_pat_SECRET_DO_NOT_LEAK';

// Read-only views (syncRepo must never write through them) ...
function memKv(init = {}) {
  const m = new Map(Object.entries(structuredClone(init)));
  return {
    m,
    async get(k) {
      return m.has(k) ? structuredClone(m.get(k)) : undefined;
    },
  };
}
function memHistory() {
  const m = new Map();
  return {
    m,
    async getAllKeys() {
      return [...m.keys()];
    },
  };
}
// ... and ONE atomic commit, like db.js commitSync (append-only history).
function memCommit(kvS, histS, log) {
  return async ({ kv: values, history: recs }) => {
    if (log) log.push({ values: Object.keys(values), history: recs.map((r) => r.path) });
    for (const [k, v] of Object.entries(values)) kvS.m.set(k, structuredClone(v));
    for (const r of recs) if (!histS.m.has(r.path)) histS.m.set(r.path, structuredClone(r));
  };
}

const bankLine = (n) =>
  JSON.stringify({
    source_id: `orig:${n}`,
    question: `The committee will ------- the proposal next week. (${n})`,
    choices: { A: 'review', B: 'reviewing', C: 'reviewed', D: 'reviewer' },
    correct_choice: 'A',
    category: '品詞問題',
  });

let gh, client, kv, history, commits;
const sync = (opts = {}) => syncRepo({ client, kv, history, commit: memCommit(kv, history, commits), ...opts });
const clientWith = (fetch) =>
  createGitHubClient({ owner: 'Takuya628', repo: 'toeic-data', branch: 'main', token: TOKEN, fetch });
beforeEach(() => {
  gh = mockGitHub();
  client = clientWith(gh.fetch);
  kv = memKv();
  history = memHistory();
  commits = [];
});
const snapshotAll = () => structuredClone({ kv: [...kv.m.entries()], history: [...history.m.entries()] });

const seed = () => {
  gh.files.set(BANK_PATH, [1, 2, 3].map(bankLine).join('\n') + '\n');
  gh.files.set('keys/test-01.json', JSON.stringify({ test_id: 'test-01', answers: { 101: 'A' } }));
  gh.files.set('results/2026-12-01-a.json', JSON.stringify({ session_id: 'a', mode: 'part5_drill' }));
};

test('full sync fills bank / keys / results', async () => {
  seed();
  const rep = await sync();
  assert.equal(rep.bank, 3);
  assert.equal(rep.keys, 1);
  assert.equal(rep.newResults, 1);
  assert.equal(rep.incomplete, false);
  assert.equal((await kv.get('bank')).items.length, 3);
  assert.ok(history.m.has('results/2026-12-01-a.json'));
  // unchanged files are not downloaded again
  const before = gh.calls.length;
  await sync();
  const contentsCalls = gh.calls.slice(before).filter((c) => c.url.includes('/contents/'));
  assert.equal(contentsCalls.length, 0);
});

// R1-02
for (const [name, breakIt, kind] of [
  ['revoked PAT (401)', (g) => g.setMode('401'), null],
  ['permission lost (403)', (g) => g.setMode('403'), null],
  ['repository gone / no access (404)', (g) => (g.state.repoExists = false), 'repo'],
  ['branch misconfigured (404)', (g) => g.state.branches.delete('main'), 'branch'],
  ['network down', (g) => g.setMode('offline'), null],
]) {
  test(`R1-02: ${name} keeps the offline cache intact`, async () => {
    seed();
    await sync();
    const snapshot = structuredClone([...kv.m.entries()]);
    const histSize = history.m.size;
    breakIt(gh);
    await assert.rejects(
      () => sync(),
      (e) => (kind ? e.kind === kind : true) && !String(e.message).includes(TOKEN),
    );
    assert.deepEqual([...kv.m.entries()], snapshot);
    assert.equal((await kv.get('bank')).items.length, 3);
    assert.equal(Object.keys(await kv.get('keys')).length, 1);
    assert.equal(history.m.size, histSize);
  });
}

test('R1-02: failure while downloading a key keeps the previous bank and keys', async () => {
  seed();
  await sync();
  const snapshot = structuredClone([...kv.m.entries()]);
  gh.files.set(BANK_PATH, [1, 2, 3, 4].map(bankLine).join('\n'));
  gh.files.set('keys/test-02.json', JSON.stringify({ test_id: 'test-02' }));
  const real = gh.fetch;
  const flaky = createGitHubClient({
    owner: 'Takuya628', repo: 'toeic-data', branch: 'main', token: TOKEN,
    fetch: async (url, init) => {
      if (url.includes('/contents/keys/test-02.json')) throw new TypeError('Failed to fetch');
      return real(url, init);
    },
  });
  await assert.rejects(() => sync({ client: flaky }));
  assert.deepEqual([...kv.m.entries()], snapshot);
});

test('R1-02: verified repo + branch with no bank / keys / results dirs -> empty (legitimately)', async () => {
  kv = memKv({ bank: { items: [{ source_id: 'old' }], sha: 'x', errors: [] } });
  const rep = await sync();
  assert.equal((await kv.get('bank')).items.length, 0);
  assert.equal(rep.bank, 0);
  assert.equal(rep.keys, 0);
  assert.equal(rep.newResults, 0);
});

test('R1-02: the repository and branch are checked before anything is listed', async () => {
  seed();
  await sync();
  const urls = gh.calls.map((c) => new URL(c.url).pathname);
  assert.equal(urls[0], '/repos/Takuya628/toeic-data');
  assert.equal(urls[1], '/repos/Takuya628/toeic-data/branches/main');
  assert.match(urls[2], /\/git\/trees\/tree-main-1$/);
  assert.equal(new URL(gh.calls[2].url).searchParams.get('recursive'), '1');
});

// R1-03
test('R1-03: a bank larger than 1 MB is fetched via object media type + raw fallback', async () => {
  const lines = [];
  for (let i = 0; Buffer.byteLength(lines.join('\n')) < ONE_MB + 50_000; i++) lines.push(bankLine(i));
  const text = lines.join('\n') + '\n';
  gh.files.set(BANK_PATH, text);
  // the default media type is refused by GitHub for > 1 MB
  const plain = await gh.fetch(`https://api.github.com/repos/Takuya628/toeic-data/contents/${BANK_PATH}?ref=main`, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  assert.equal(plain.status, 403);

  const f = await client.getFile(BANK_PATH);
  assert.equal(f.text, text);
  const fileCalls = gh.calls.filter((c) => c.url.includes(`/contents/${BANK_PATH}`)).slice(1);
  assert.equal(fileCalls[0].init.headers.Accept, 'application/vnd.github.object+json');
  assert.equal(fileCalls[1].init.headers.Accept, 'application/vnd.github.raw+json');

  const rep = await sync();
  assert.equal(rep.bank, lines.length);
  assert.equal(rep.bankErrors, 0);
});

test('R1-03: small files decode wrapped base64 Japanese text; missing files -> null', async () => {
  const text = '{"source_id":"x:1","translation":"日本語訳です"}\n'.repeat(10);
  gh.files.set('bank/part5.jsonl', text);
  const f = await client.getFile('bank/part5.jsonl');
  assert.equal(f.text, text);
  assert.equal(await client.getFile('nope.json'), null);
  assert.equal(gh.calls.filter((c) => (c.init.headers.Accept || '').includes('raw')).length, 0);
});

// R1-09
test('R1-09: more than 1,000 results are all listed (Git Trees API, no per-directory cap)', async () => {
  for (let i = 0; i < 1205; i++) gh.files.set(`results/2026-12-01-s${i}.json`, JSON.stringify({ session_id: `s${i}` }));
  const rep = await sync();
  assert.equal(rep.newResults, 1205);
  assert.equal(rep.incomplete, false);
  assert.equal(gh.calls.filter((c) => /\/contents\/results\/?(\?|$)/.test(c.url)).length, 0);
});

test('R1-09: a truncated tree is reported as incomplete and nothing unseen is removed', async () => {
  seed();
  await sync();
  // GitHub truncates: pretend the bank and the key were cut from the listing
  gh.state.truncated = true;
  const real = gh.fetch;
  const cut = createGitHubClient({
    owner: 'Takuya628', repo: 'toeic-data', branch: 'main', token: TOKEN,
    fetch: async (url, init) => {
      const res = await real(url, init);
      if (!url.includes('/git/trees/')) return res;
      const j = await res.json();
      j.tree = j.tree.filter((e) => e.path.startsWith('results/'));
      return new Response(JSON.stringify(j), { status: 200 });
    },
  });
  const rep = await sync({ client: cut });
  assert.equal(rep.incomplete, true);
  assert.equal((await kv.get('last_sync')).incomplete, true);
  assert.equal(rep.bank, 3);
  assert.equal((await kv.get('bank')).items.length, 3);
  assert.equal(Object.keys(await kv.get('keys')).length, 1);
});

// R1-02 (round 2): results are downloaded BEFORE anything is written, and
// bank / keys / history / last_sync are applied in ONE commit.
for (const [name, fail] of [
  ['401 on a result file', () => new Response('{"message":"Bad credentials"}', { status: 401 })],
  ['403 on a result file', () => new Response('{"message":"Forbidden"}', { status: 403 })],
  ['network error on a result file', () => { throw new TypeError('Failed to fetch'); }],
]) {
  test(`R1-02: ${name} leaves the old bank, keys and history completely untouched`, async () => {
    seed();
    await sync();
    const before = snapshotAll();
    const commitsBefore = commits.length;
    // Upstream moved on: new bank, new key, and new results to download.
    gh.files.set(BANK_PATH, [1, 2, 3, 4, 5].map(bankLine).join('\n'));
    gh.files.set('keys/test-02.json', JSON.stringify({ test_id: 'test-02', answers: { 101: 'B' } }));
    for (let i = 0; i < 6; i++) gh.files.set(`results/2026-12-02-n${i}.json`, JSON.stringify({ session_id: `n${i}` }));
    let resultCalls = 0;
    const flaky = clientWith(async (url, init) => {
      // let the bank, the key and a few results succeed, then break one result
      if (url.includes('/contents/results/2026-12-02-n') && ++resultCalls === 3) return fail();
      return gh.fetch(url, init);
    });
    await assert.rejects(() => sync({ client: flaky }), (e) => !String(e.message).includes(TOKEN));
    assert.equal(commits.length, commitsBefore, 'nothing may be committed');
    assert.deepEqual(snapshotAll(), before);
    assert.equal((await kv.get('bank')).items.length, 3);
    assert.deepEqual(Object.keys(await kv.get('keys')), ['test-01']);
    assert.equal(history.m.size, 1);
    // the bank and key really were downloaded before the failure
    assert.ok(gh.calls.some((c) => c.url.includes(`/contents/${BANK_PATH}`)));
    assert.ok(resultCalls >= 3);
  });
}

test('R1-02: a successful sync applies bank + keys + history + last_sync in a single commit', async () => {
  seed();
  await sync();
  assert.equal(commits.length, 1);
  assert.deepEqual(commits[0].values.sort(), ['bank', 'keys', 'last_sync']);
  assert.deepEqual(commits[0].history, ['results/2026-12-01-a.json']);
  await assert.rejects(() => syncRepo({ client, kv, history }), /commit/);
});

// R2-02
test('R2-02: a PUBLIC repository is refused before listing; cache and history are kept', async () => {
  seed();
  await sync();
  const before = snapshotAll();
  gh.files.clear(); // an empty public repo must not wipe the offline cache
  gh.state.private = false;
  const n = gh.calls.length;
  await assert.rejects(() => sync(), (e) => e.kind === 'public-repo');
  assert.deepEqual(snapshotAll(), before);
  assert.equal((await kv.get('bank')).items.length, 3);
  assert.equal(Object.keys(await kv.get('keys')).length, 1);
  assert.equal(history.m.size, 1);
  // only the repository itself was queried: no branch / tree / contents reads
  assert.deepEqual(gh.calls.slice(n).map((c) => new URL(c.url).pathname), ['/repos/Takuya628/toeic-data']);
});

// R2-03
test('R2-03: tree and every Contents read are pinned to one commit even if the branch moves', async () => {
  const lines = [];
  for (let i = 0; Buffer.byteLength(lines.join('\n')) < ONE_MB + 50_000; i++) lines.push(bankLine(i));
  const oldBank = lines.join('\n') + '\n';
  gh.files.set(BANK_PATH, oldBank); // > 1 MB: object request + raw request
  gh.files.set('keys/test-01.json', JSON.stringify({ test_id: 'test-01', answers: { 101: 'A' } }));
  gh.files.set('results/2026-12-01-a.json', JSON.stringify({ session_id: 'a', v: 'old' }));
  let version = 0;
  const push = () => {
    version++;
    gh.files.set(BANK_PATH, [1, 2].map(bankLine).join('\n') + `\n// v${version}`);
    gh.files.set('keys/test-01.json', JSON.stringify({ test_id: 'test-01', answers: { 101: 'D' }, v: version }));
    gh.files.set('results/2026-12-01-a.json', JSON.stringify({ session_id: 'a', v: `new${version}` }));
  };
  const racing = clientWith(async (url, init) => {
    const res = await gh.fetch(url, init);
    // The branch advances right after the listing, and again after the first
    // (object) request of the large bank file, before its raw body is read.
    if (url.includes('/git/trees/')) push();
    if (url.includes(`/contents/${BANK_PATH}`) && (init.headers.Accept || '').includes('object')) push();
    return res;
  });
  const rep = await sync({ client: racing });
  const pinned = gh.calls.find((c) => c.url.includes('/branches/main'));
  const commitSha = 'commit-main-1';
  assert.ok(pinned);
  assert.equal(rep.commit, commitSha);
  const contents = gh.calls.filter((c) => c.url.includes('/contents/'));
  assert.ok(contents.length >= 4);
  for (const c of contents) assert.equal(new URL(c.url).searchParams.get('ref'), commitSha, c.url);
  assert.match(gh.calls.find((c) => c.url.includes('/git/trees/')).url, /\/git\/trees\/tree-main-1\?/);
  // everything comes from the pinned snapshot, blob sha and body agree
  const bank = await kv.get('bank');
  assert.equal(bank.items.length, lines.length);
  const snap = gh.commits.get(commitSha);
  assert.equal(snap.get(BANK_PATH), oldBank);
  const tree = await (await gh.fetch(`https://api.github.com/repos/Takuya628/toeic-data/git/trees/tree-main-1?recursive=1`, { headers: {} })).json();
  assert.equal(bank.sha, tree.tree.find((e) => e.path === BANK_PATH).sha);
  assert.equal((await kv.get('keys'))['test-01'].key.answers[101], 'A');
  assert.equal(history.m.get('results/2026-12-01-a.json').result.v, 'old');
  // the live tip really did move (twice) during the sync
  assert.equal(version, 2);
  assert.notEqual(gh.files.get(BANK_PATH), oldBank);
  // a fresh sync picks up the new tip (new pinned commit)
  const rep2 = await sync();
  assert.equal(rep2.commit, 'commit-main-2');
  assert.equal((await kv.get('keys'))['test-01'].key.answers[101], 'D');
});
