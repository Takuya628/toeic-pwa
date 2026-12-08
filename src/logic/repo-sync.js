// Pull bank / keys / results from the private repo into local storage.
//
// Safety rules (the offline cache must never be wiped by a bad sync):
//   1. The repository AND the configured branch are verified first. Auth,
//      permission, missing repo/branch and network errors throw before
//      anything local is written, so the cached bank / keys / history stay.
//   2. Only after both are confirmed is a missing `bank/part5.jsonl` or an
//      empty `keys/` treated as genuinely empty.
//   3. Listing uses the Git Trees API (one recursive call, no 1,000 entries
//      per directory limit). If GitHub truncates the tree the sync is marked
//      `incomplete` and nothing that was not seen is removed.
//   4. All remote reads for bank and keys finish before any write.
// Files are content-addressed by GitHub `sha`, so unchanged files are skipped.
//
// `kv` is {get(key), set(key, value)}; `history` is {getAllKeys(), put(rec)}.

import { GitHubError } from './github.js';
import { parsePart5Bank } from './jsonl.js';

export const BANK_PATH = 'bank/part5.jsonl';
const KEY_RE = /^keys\/[^/]+\.json$/;
const RESULT_RE = /^results\/[^/]+\.json$/;

async function mapLimit(items, limit, fn) {
  const out = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** A file listed in the tree vanished before we could read it: retry later. */
function vanished(path) {
  return new GitHubError(404, `File disappeared during sync: ${path}`, 'vanished');
}

export async function syncRepo({ client, kv, history, now = () => Date.now() }) {
  // 1. Verify repository + branch (throws -> nothing local is touched).
  const repoInfo = await client.getRepo();
  const branch = await client.getBranch();
  if (!branch.treeSha) throw new GitHubError(404, 'GitHub branch has no commit', 'branch');
  const tree = await client.getTree(branch.treeSha);
  const blobs = tree.entries.filter((e) => e.type === 'blob');
  const incomplete = tree.truncated;

  const report = {
    bank: null,
    bankErrors: 0,
    keys: 0,
    newResults: 0,
    incomplete,
    repoPrivate: repoInfo.private,
  };

  // 2. Bank (read first, write later).
  const bankEntry = blobs.find((f) => f.path === BANK_PATH);
  const cachedBank = await kv.get('bank');
  let nextBank = null; // null = keep cache as is
  if (!bankEntry) {
    // Confirmed repo + branch and a complete listing: the bank really is absent.
    if (!incomplete) nextBank = { items: [], sha: null, errors: [], synced_ms: now() };
  } else if (!cachedBank || cachedBank.sha !== bankEntry.sha) {
    const f = await client.getFile(BANK_PATH);
    if (!f) throw vanished(BANK_PATH);
    const parsed = parsePart5Bank(f.text);
    nextBank = { items: parsed.items, sha: f.sha, errors: parsed.errors.slice(0, 50), synced_ms: now() };
  }

  // 3. Keys.
  const keyFiles = blobs.filter((f) => KEY_RE.test(f.path));
  const cachedKeys = (await kv.get('keys')) || {};
  const nextKeys = {};
  if (incomplete) {
    // Unseen keys may still exist remotely: keep them.
    for (const [id, rec] of Object.entries(cachedKeys)) nextKeys[id] = rec;
  }
  await mapLimit(keyFiles, 4, async (f) => {
    const old = Object.values(cachedKeys).find((k) => k.path === f.path);
    if (old && old.sha === f.sha) {
      nextKeys[old.key.test_id] = old;
      return;
    }
    const file = await client.getFile(f.path);
    if (!file) throw vanished(f.path);
    try {
      const key = JSON.parse(file.text);
      const name = f.path.slice('keys/'.length);
      const testId = key.test_id || name.replace(/\.json$/, '');
      nextKeys[testId] = { path: f.path, sha: file.sha, key: { ...key, test_id: testId } };
    } catch {
      /* skip malformed key file */
    }
  });

  // 4. Every read for bank / keys succeeded: commit them.
  if (nextBank) await kv.set('bank', nextBank);
  report.bank = (nextBank || cachedBank || { items: [] }).items.length;
  report.bankErrors = ((nextBank || cachedBank || {}).errors || []).length;
  await kv.set('keys', nextKeys);
  report.keys = Object.keys(nextKeys).length;

  // 5. Results (immutable, history is append-only: fetch only unknown paths).
  const resultFiles = blobs.filter((f) => RESULT_RE.test(f.path));
  const known = new Set(await history.getAllKeys());
  const missing = resultFiles.filter((f) => !known.has(f.path));
  await mapLimit(missing, 4, async (f) => {
    const file = await client.getFile(f.path);
    if (!file) return;
    try {
      await history.put({ path: f.path, sha: file.sha, result: JSON.parse(file.text), local: false });
      report.newResults++;
    } catch {
      /* skip malformed result */
    }
  });

  await kv.set('last_sync', { ms: now(), report, incomplete });
  return report;
}
