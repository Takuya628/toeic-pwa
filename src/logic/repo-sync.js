// Pull bank / keys / results from the private repo into local storage.
//
// Safety rules (the offline cache must never be wiped by a bad sync):
//   1. The repository is verified to exist AND be PRIVATE, then the branch is
//      resolved. Auth, permission, public / missing repo or branch and network
//      errors throw before anything local is written.
//   2. The branch tip is resolved ONCE to a commit SHA. The listing (the tree
//      of that very commit) and every file read (`?ref=<commitSha>`) are pinned
//      to it, so a push during the sync can never mix old blob SHAs with new
//      file bodies.
//   3. Only after the repo + branch are confirmed is a missing
//      `bank/part5.jsonl` or an empty `keys/` treated as genuinely empty.
//   4. Listing uses the Git Trees API (one recursive call, no 1,000 entries
//      per directory limit). If GitHub truncates the tree the sync is marked
//      `incomplete` and nothing that was not seen is removed.
//   5. ALL network reads (bank, keys AND new results) finish before any local
//      write. Then bank / keys / history / last_sync are applied with ONE call
//      to `commit()`, which the app runs as a single IndexedDB readwrite
//      transaction (db.js commitSync). Any failure before that leaves the
//      previous bank, keys and history byte-for-byte unchanged.
// Files are content-addressed by GitHub `sha`, so unchanged files are skipped.
//
// `kv` is {get(key)} and `history` is {getAllKeys()} (read only here);
// `commit({kv: {key: value}, history: [rec]})` applies everything atomically.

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

export async function syncRepo({ client, kv, history, commit, now = () => Date.now() }) {
  if (typeof commit !== 'function') throw new Error('syncRepo requires an atomic commit()');
  // 1. Verify repository (must be private) + branch. Throws -> nothing local is touched.
  // assertPrivateRepo() = getRepo() + `private === true` check (kind 'public-repo').
  await client.assertPrivateRepo();
  const branch = await client.getBranch();
  if (!branch.commitSha || !branch.treeSha) throw new GitHubError(404, 'GitHub branch has no commit', 'branch');
  // 2. Pin everything to this commit: its tree (immutable) and `?ref=<commitSha>`.
  const ref = branch.commitSha;
  const getFile = (path) => client.getFile(path, { ref });
  const tree = await client.getTree(branch.treeSha);
  const blobs = tree.entries.filter((e) => e.type === 'blob');
  const incomplete = tree.truncated;

  const report = {
    bank: null,
    bankErrors: 0,
    keys: 0,
    newResults: 0,
    incomplete,
    repoPrivate: true,
    commit: ref,
  };

  // 3. Bank (read only; written in the final commit).
  const bankEntry = blobs.find((f) => f.path === BANK_PATH);
  const cachedBank = await kv.get('bank');
  let nextBank = null; // null = keep cache as is
  if (!bankEntry) {
    // Confirmed repo + branch and a complete listing: the bank really is absent.
    if (!incomplete) nextBank = { items: [], sha: null, errors: [], synced_ms: now() };
  } else if (!cachedBank || cachedBank.sha !== bankEntry.sha) {
    const f = await getFile(BANK_PATH);
    if (!f) throw vanished(BANK_PATH);
    const parsed = parsePart5Bank(f.text);
    nextBank = { items: parsed.items, sha: f.sha, errors: parsed.errors.slice(0, 50), synced_ms: now() };
  }

  // 4. Keys.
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
    const file = await getFile(f.path);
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

  // 5. Results (immutable, history is append-only: fetch only unknown paths).
  //    Still read only: a 401 / 403 / network error here aborts the whole sync.
  const resultFiles = blobs.filter((f) => RESULT_RE.test(f.path));
  const known = new Set(await history.getAllKeys());
  const missing = resultFiles.filter((f) => !known.has(f.path));
  const newHistory = [];
  await mapLimit(missing, 4, async (f) => {
    const file = await getFile(f.path);
    if (!file) return;
    try {
      newHistory.push({ path: f.path, sha: file.sha, result: JSON.parse(file.text), local: false });
    } catch {
      /* skip malformed result */
    }
  });

  // 6. Every read succeeded: apply bank / keys / history / last_sync at once.
  const finalBank = nextBank || cachedBank || { items: [] };
  report.bank = finalBank.items.length;
  report.bankErrors = (finalBank.errors || []).length;
  report.keys = Object.keys(nextKeys).length;
  report.newResults = newHistory.length;
  const kvValues = { keys: nextKeys, last_sync: { ms: now(), report, incomplete } };
  if (nextBank) kvValues.bank = nextBank;
  await commit({ kv: kvValues, history: newHistory });
  return report;
}
