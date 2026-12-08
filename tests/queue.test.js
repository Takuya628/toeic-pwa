import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubClient } from '../src/logic/github.js';
import { createMemoryStore, enqueueResult, flushQueue, pendingCount } from '../src/logic/queue.js';

const TOKEN = 'github_pat_SECRET_DO_NOT_LEAK';

/** In-memory fake of the GitHub Contents API. */
function mockGitHub() {
  const files = new Map(); // path -> base64 content
  const calls = [];
  let mode = 'ok'; // ok | offline | 500 | 401 | lose-response
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (mode === 'offline') throw new TypeError('Failed to fetch');
    if (mode === '500') return json(500, { message: 'Server Error' });
    if (mode === '401') return json(401, { message: 'Bad credentials' });
    const u = new URL(url);
    const m = u.pathname.match(/^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/);
    if (!m) return json(200, { full_name: 'o/r', private: true, permissions: { push: true } });
    const path = decodeURIComponent(m[1]);
    if (init.method === 'PUT') {
      const body = JSON.parse(init.body);
      if (files.has(path) && !body.sha) return json(422, { message: '"sha" wasn\'t supplied.' });
      files.set(path, body.content);
      if (mode === 'lose-response') throw new TypeError('connection reset');
      return json(201, { content: { path, sha: 'sha-' + path } });
    }
    if (!files.has(path)) return json(404, { message: 'Not Found' });
    const content = files.get(path).replace(/(.{60})/g, '$1\n'); // GitHub wraps base64
    return json(200, { type: 'file', encoding: 'base64', content, sha: 'sha-' + path, size: 1 });
  };
  return { fetch, files, calls, setMode: (m2) => (mode = m2) };
}

const mkResult = (id) => ({
  schema_version: 1,
  session_id: id,
  mode: 'part5_drill',
  started_at: '2026-12-08T17:15:00+09:00',
  finished_at: '2026-12-08T17:22:30+09:00',
  summary: { total: 1 },
  items: [{ source_id: 'x:1', category: '品詞問題（日本語）' }],
});

let gh, client, store;
beforeEach(() => {
  gh = mockGitHub();
  client = createGitHubClient({ owner: 'Takuya628', repo: 'toeic-data', branch: 'main', token: TOKEN, fetch: gh.fetch });
  store = createMemoryStore();
});

test('enqueue is idempotent per session path', async () => {
  const a = await enqueueResult(store, mkResult('20261208-171500-ab12'));
  const b = await enqueueResult(store, mkResult('20261208-171500-ab12'));
  assert.equal(a.path, 'results/2026-12-08-20261208-171500-ab12.json');
  assert.equal(b.created_ms, a.created_ms);
  assert.equal(await pendingCount(store), 1);
});

test('online flush uploads once with UTF-8 base64 body and Bearer token', async () => {
  await enqueueResult(store, mkResult('s-1'));
  const r = await flushQueue({ store, client, online: true });
  assert.deepEqual(r, { sent: 1, failed: 0, remaining: 0, stopped: null });
  const put = gh.calls.find((c) => c.init.method === 'PUT');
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
  assert.equal(gh.calls.filter((c) => c.init.method === 'PUT').length, 1);
});

test('offline: nothing is sent, entries stay pending, then retry succeeds', async () => {
  await enqueueResult(store, mkResult('s-1'));
  await enqueueResult(store, mkResult('s-2'));
  assert.equal((await flushQueue({ store, client, online: false })).stopped, 'offline');
  assert.equal(gh.calls.length, 0);
  gh.setMode('offline'); // navigator.onLine lied: fetch throws
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.stopped, 'offline');
  assert.equal(r.remaining, 2);
  const e = await store.get('results/2026-12-08-s-1.json');
  assert.equal(e.status, 'pending');
  assert.equal(e.attempts, 1);
  gh.setMode('ok');
  const r2 = await flushQueue({ store, client, online: true });
  assert.equal(r2.sent, 2);
  assert.equal(await pendingCount(store), 0);
});

test('lost response: retry hits 422, remote is the same session -> marked sent (no duplicate)', async () => {
  await enqueueResult(store, mkResult('s-1'));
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
  gh.files.set('results/2026-12-08-s-1.json', Buffer.from(JSON.stringify({ session_id: 'other' })).toString('base64'));
  await enqueueResult(store, mkResult('s-1'));
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.failed, 1);
  const e = await store.get('results/2026-12-08-s-1.json');
  assert.equal(e.status, 'conflict');
  assert.equal(JSON.parse(Buffer.from(gh.files.get(e.path), 'base64').toString()).session_id, 'other');
  assert.equal(await pendingCount(store), 0);
});

test('5xx -> failed (retryable); 401 stops the run; errors never contain the token', async () => {
  await enqueueResult(store, mkResult('s-1'));
  await enqueueResult(store, mkResult('s-2'));
  gh.setMode('500');
  const r = await flushQueue({ store, client, online: true });
  assert.equal(r.failed, 2);
  assert.equal(r.remaining, 2);
  gh.setMode('401');
  const r2 = await flushQueue({ store, client, online: true });
  assert.equal(r2.stopped, 'auth');
  assert.equal(r2.failed, 1);
  const all = await store.getAll();
  for (const e of all) assert.ok(!String(e.last_error).includes(TOKEN));
  gh.setMode('ok');
  assert.equal((await flushQueue({ store, client, online: true })).sent, 2);
});

test('entries stuck in "sending" (app killed) are retried; concurrent flushes share one run', async () => {
  const e = await enqueueResult(store, mkResult('s-1'));
  await store.put({ ...e, status: 'sending' });
  const [a, b] = await Promise.all([flushQueue({ store, client }), flushQueue({ store, client })]);
  assert.equal(a, b);
  assert.equal(a.sent, 1);
  assert.equal(gh.calls.filter((c) => c.init.method === 'PUT').length, 1);
});

test('no client configured -> stopped without touching entries', async () => {
  await enqueueResult(store, mkResult('s-1'));
  const r = await flushQueue({ store, client: null });
  assert.equal(r.stopped, 'no-client');
  assert.equal(r.remaining, 1);
});

test('github client decodes wrapped base64 Japanese files and lists missing dirs as []', async () => {
  const text = '{"source_id":"x:1","translation":"日本語訳です"}\n'.repeat(10);
  gh.files.set('bank/part5.jsonl', Buffer.from(text).toString('base64'));
  const f = await client.getFile('bank/part5.jsonl');
  assert.equal(f.text, text);
  assert.equal(await client.getFile('nope.json'), null);
  assert.deepEqual(await client.listDir('keys'), []);
  const info = await client.testConnection();
  assert.equal(info.private, true);
});
