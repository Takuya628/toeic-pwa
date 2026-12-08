import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubClient } from '../src/logic/github.js';
import {
  createMemoryStore, enqueueResult, flushQueue, pendingCount, discardEntry, retargetEntry,
  buildFinishCommit, sameContent, serializeResult,
} from '../src/logic/queue.js';
import { mockGitHub } from './helpers/mock-github.js';

const TOKEN = 'github_pat_SECRET_DO_NOT_LEAK';
const TARGET = { owner: 'Takuya628', repo: 'toeic-data', branch: 'main' };

const mkResult = (id, extra = {}) => ({
  schema_version: 1,
  session_id: id,
  mode: 'part5_drill',
  started_at: '2026-12-08T17:15:00+09:00',
  finished_at: '2026-12-08T17:22:30+09:00',
  summary: { total: 1 },
  items: [{ source_id: 'x:1', category: '品詞問題（日本語）' }],
  ...extra,
});

let gh, client, store;
const enqueue = (id, target = TARGET, extra) => enqueueResult(store, mkResult(id, extra), { target });

beforeEach(() => {
  gh = mockGitHub();
  client = createGitHubClient({ ...TARGET, token: TOKEN, fetch: gh.fetch });
  store = createMemoryStore();
});

test('enqueue is idempotent per session path and pins the destination', async () => {
  const a = await enqueue('20261208-171500-ab12');
  const b = await enqueue('20261208-171500-ab12');
  assert.equal(a.path, 'results/2026-12-08-20261208-171500-ab12.json');
  assert.equal(b.created_ms, a.created_ms);
  assert.deepEqual(a.target, TARGET);
  assert.equal(await pendingCount(store), 1);
  await assert.rejects(() => enqueueResult(store, mkResult('no-target')), /target/);
});

test('online flush uploads once with UTF-8 base64 body and Bearer token', async () => {
  await enqueue('s-1');
  const r = await flushQueue({ store, client, online: true });
  assert.deepEqual(r, { sent: 1, failed: 0, remaining: 0, mismatched: 0, stopped: null });
  const put = gh.puts()[0];
  assert.equal(put.init.headers.Authorization, `Bearer ${TOKEN}`);
  const body = JSON.parse(put.init.body);
  assert.equal(body.branch, 'main');
  assert.equal(body.sha, undefined); // never overwrite
  const decoded = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
  assert.equal(decoded.items[0].category, '品詞問題（日本語）');
  assert.ok(!put.init.body.includes(TOKEN), 'token must not be inside the payload');
  // second flush does nothing
  const r2 = await flushQueue({ store, client, online: true });
  assert.equal(r2.sent, 0);
  assert.equal(gh.puts().length, 1);
});

test('offline: nothing is sent, entries stay pending, then retry succeeds', async () => {
  await enqueue('s-1');
  await enqueue('s-2');
  assert.equal((await flushQueue({ store, client, online: false })).stopped, 'offline');
  assert.equal(gh.calls.length, 0);
  gh.setMode('offline'); // navigator.onLine lied: fetch throws
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.stopped, 'offline');
  assert.equal(r.remaining, 2);
  gh.setMode('ok');
  const r2 = await flushQueue({ store, client, online: true });
  assert.equal(r2.sent, 2);
  assert.equal(await pendingCount(store), 0);
});

test('lost response: retry hits 422, remote has identical content -> marked sent (no duplicate)', async () => {
  await enqueue('s-1');
  gh.setMode('lose-response');
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.stopped, 'offline');
  assert.equal(gh.files.size, 1); // server actually stored it
  gh.setMode('ok');
  const r2 = await flushQueue({ store, client, online: true });
  assert.equal(r2.sent, 1);
  assert.equal((await store.get('results/2026-12-08-s-1.json')).status, 'sent');
  assert.equal(gh.files.size, 1);
});

test('different file at the same path -> conflict, never overwritten', async () => {
  gh.files.set('results/2026-12-08-s-1.json', JSON.stringify({ session_id: 'other' }));
  await enqueue('s-1');
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.failed, 1);
  const e = await store.get('results/2026-12-08-s-1.json');
  assert.equal(e.status, 'conflict');
  assert.equal(JSON.parse(gh.files.get(e.path)).session_id, 'other');
  assert.equal(await pendingCount(store), 0);
});

// R1-06
test('R1-06: 409/422 with the SAME session_id but different content -> conflict (not sent)', async () => {
  gh.files.set('results/2026-12-08-s-1.json', serializeResult(mkResult('s-1', { summary: { total: 1, correct: 0 } })));
  await enqueue('s-1', TARGET, { summary: { total: 1, correct: 1 } });
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.sent, 0);
  assert.equal(r.failed, 1);
  const e = await store.get('results/2026-12-08-s-1.json');
  assert.equal(e.status, 'conflict');
  assert.match(e.last_error, /conflict/);
  assert.equal(JSON.parse(gh.files.get(e.path)).summary.correct, 0); // untouched
});

test('R1-06: 409/422 with identical JSON (other formatting / key order) -> sent', async () => {
  const res = mkResult('s-1');
  gh.files.set('results/2026-12-08-s-1.json', JSON.stringify(Object.fromEntries(Object.entries(res).reverse())));
  await enqueue('s-1');
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.sent, 1);
  assert.equal((await store.get('results/2026-12-08-s-1.json')).status, 'sent');
  assert.equal(sameContent('{"a":1,"b":[1,2]}', '{ "b": [1, 2], "a": 1 }\n'), true);
  assert.equal(sameContent('{"a":1,"b":[2,1]}', '{"a":1,"b":[1,2]}'), false);
  assert.equal(sameContent('not json', '{}'), false);
});

test('5xx on repo check stops before upload; 401 stops; errors never contain the token', async () => {
  await enqueue('s-1');
  await enqueue('s-2');
  gh.setMode('500');
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.stopped, 'repo');
  assert.equal(gh.puts().length, 0);
  gh.setMode('401');
  const r2 = await flushQueue({ store, client, online: true });
  assert.equal(r2.stopped, 'auth');
  for (const e of await store.getAll()) assert.ok(!String(e.last_error).includes(TOKEN));
  gh.setMode('ok');
  assert.equal((await flushQueue({ store, client, online: true })).sent, 2);
});

test('HTTP error on PUT: failed (retryable), each entry attempted exactly once per run', async () => {
  await enqueue('s-1');
  await enqueue('s-2');
  const failing = createGitHubClient({
    ...TARGET,
    token: TOKEN,
    fetch: async (url, init = {}) =>
      init.method === 'PUT' ? new Response('{"message":"boom"}', { status: 502 }) : gh.fetch(url, init),
  });
  const r = await flushQueue({ store, client: failing, online: true });
  assert.equal(r.failed, 2);
  assert.equal(r.remaining, 2);
  assert.equal((await store.get('results/2026-12-08-s-1.json')).attempts, 1);
  assert.equal((await store.get('results/2026-12-08-s-2.json')).attempts, 1);
  assert.equal((await store.get('results/2026-12-08-s-1.json')).status, 'failed');
});

test('entries stuck in "sending" (app killed) are retried; concurrent flushes share one run', async () => {
  const e = await enqueue('s-1');
  await store.put({ ...e, status: 'sending' });
  const [a, b] = await Promise.all([flushQueue({ store, client }), flushQueue({ store, client })]);
  assert.equal(a, b);
  assert.equal(a.sent, 1);
  assert.equal(gh.puts().length, 1);
});

test('no client configured -> stopped without touching entries', async () => {
  await enqueue('s-1');
  const r = await flushQueue({ store, client: null });
  assert.equal(r.stopped, 'no-client');
  assert.equal(r.remaining, 1);
});

// R1-01
test('R1-01: entries pinned to another destination are never sent to the current one', async () => {
  await enqueue('s-1', { owner: 'someone', repo: 'public-notes', branch: 'main' });
  await enqueue('s-2', { ...TARGET, branch: 'dev' });
  await enqueue('s-3');
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.sent, 1);
  assert.equal(r.mismatched, 2);
  assert.equal(r.remaining, 2);
  assert.deepEqual([...gh.files.keys()], ['results/2026-12-08-s-3.json']);
  assert.equal((await store.get('results/2026-12-08-s-1.json')).status, 'pending');
  // owner / repo comparison is case-insensitive (GitHub semantics)
  const upper = createGitHubClient({ owner: 'TAKUYA628', repo: 'TOEIC-DATA', branch: 'main', token: TOKEN, fetch: gh.fetch });
  assert.equal((await flushQueue({ store, client: upper, online: true })).mismatched, 2);
});

test('R1-01: legacy entries without a pinned target are held as mismatched', async () => {
  const e = await enqueue('s-1');
  delete e.target;
  await store.put(e);
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.sent, 0);
  assert.equal(r.mismatched, 1);
  assert.equal(gh.puts().length, 0);
});

test('R1-01: explicit retarget / discard of mismatched entries', async () => {
  await enqueue('s-1', { owner: 'x', repo: 'old', branch: 'main' });
  await enqueue('s-2', { owner: 'x', repo: 'old', branch: 'main' });
  assert.equal(await retargetEntry(store, 'results/2026-12-08-s-1.json', TARGET), true);
  assert.equal(await discardEntry(store, 'results/2026-12-08-s-2.json'), true);
  const r = await flushQueue({ store, client, online: true });
  assert.deepEqual(r, { sent: 1, failed: 0, remaining: 0, mismatched: 0, stopped: null });
  assert.equal(await store.get('results/2026-12-08-s-2.json'), undefined);
  // sent entries cannot be discarded or retargeted
  assert.equal(await discardEntry(store, 'results/2026-12-08-s-1.json'), false);
  assert.equal(await retargetEntry(store, 'results/2026-12-08-s-1.json', TARGET), false);
});

test('R1-01: a public repository is a HARD block, nothing is uploaded', async () => {
  gh.state.private = false;
  await enqueue('s-1');
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.stopped, 'public-repo');
  assert.equal(r.sent, 0);
  assert.equal(gh.puts().length, 0);
  assert.equal((await store.get('results/2026-12-08-s-1.json')).status, 'pending');
  await assert.rejects(() => client.assertPrivateRepo(), (e) => e.kind === 'public-repo');
  gh.state.private = true;
  assert.equal((await flushQueue({ store, client, online: true })).sent, 1);
});

test('R1-01: missing / inaccessible repository stops before any upload', async () => {
  gh.state.repoExists = false;
  await enqueue('s-1');
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.stopped, 'repo');
  assert.equal(gh.puts().length, 0);
});

test('no API call at all when nothing is queued for the current target', async () => {
  await enqueue('s-1', { owner: 'x', repo: 'y', branch: 'main' });
  await flushQueue({ store, client, online: true });
  assert.equal(gh.calls.length, 0);
});

// R1-05
test('R1-05: entries added during the upload loop are picked up by the re-check', async () => {
  await enqueue('s-1');
  let late = null;
  gh.state.onPut = (path) => {
    if (path.endsWith('s-1.json')) late = enqueue('s-2');
  };
  const origGetAll = store.getAll;
  store.getAll = async () => {
    if (late) await late; // make the late enqueue visible deterministically
    return origGetAll();
  };
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.sent, 2);
  assert.equal(r.remaining, 0);
  assert.equal(gh.files.size, 2);
});

test('R1-05: a flushQueue() call during a run joins it and its entry is still sent', async () => {
  await enqueue('s-1');
  let joined = null;
  gh.state.onPut = (path) => {
    if (!path.endsWith('s-1.json')) return;
    joined = enqueue('s-2').then(() => flushQueue({ store, client, online: true }));
  };
  const first = flushQueue({ store, client, online: true });
  const r = await first;
  const r2 = await joined;
  assert.equal(await pendingCount(store), 0);
  assert.equal(gh.files.size, 2);
  assert.equal(gh.puts().length, 2);
  assert.equal(r.sent + (r2 === r ? 0 : r2.sent), 2);
});

test('R1-05: the re-check stops on a network error (no endless retry loop)', async () => {
  await enqueue('s-1');
  gh.state.onPut = () => {
    gh.setMode('offline');
    enqueue('s-2');
  };
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.stopped, 'offline');
  assert.equal(r.sent, 1);
  assert.equal(gh.puts().length, 2); // s-1 sent, s-2 tried once, then the run stops
  assert.equal((await store.get('results/2026-12-08-s-2.json')).status, 'pending');
});

// R1-08
test('R1-08: buildFinishCommit bundles queue entry + history + active-session removal', () => {
  const res = mkResult('s-9');
  const c = buildFinishCommit(res, { target: TARGET, now: 1, activeKey: 'active_drill' });
  assert.equal(c.queue.path, 'results/2026-12-08-s-9.json');
  assert.deepEqual(c.queue.target, TARGET);
  assert.equal(c.queue.status, 'pending');
  assert.deepEqual(c.history, { path: c.queue.path, sha: null, result: res, local: true });
  assert.equal(c.kvDelete, 'active_drill');
  assert.throws(() => buildFinishCommit(res, { activeKey: 'active_drill' }), /target/);
});
