// Result upload queue.
//
// Every finished session is stored locally FIRST (IndexedDB in the app, an
// in-memory store in tests) and only then uploaded with the Contents API.
//
// Entry states:
//   pending  -> sending -> sent
//                       -> pending  (offline / network error: retried later)
//                       -> failed   (HTTP error: retried later, error kept)
//                       -> conflict (a DIFFERENT file already exists at the path; never overwritten)
// Entries left in `sending` (app killed mid-upload) are treated as pending.
//
// Destination pinning:
//   Each entry records the {owner, repo, branch} that was configured when the
//   session finished. An entry is only ever uploaded to that exact target; if
//   the settings now point elsewhere it is skipped ("mismatch") until the user
//   restores the settings, explicitly re-targets it, or discards it.
//   Before uploading anything the repository must be confirmed PRIVATE: a
//   public repository is a hard block, nothing is sent.
//
// Idempotency:
//   - enqueueResult() is keyed by path (results/<date>-<session_id>.json): a
//     second enqueue of the same session is a no-op.
//   - Uploads never send `sha`, so GitHub refuses to overwrite an existing file
//     (409/422). We then read the remote file: only if its JSON content is
//     identical to ours (the earlier upload succeeded but the response was
//     lost) is the entry marked `sent`; anything else is a `conflict`.

import { isNetworkError, sameTarget } from './github.js';
import { resultPath } from './ids.js';

export const RETRYABLE = new Set(['pending', 'sending', 'failed']);
const HARD_STOPS = new Set(['offline', 'auth', 'no-client', 'public-repo', 'repo']);

/** Simple Map-backed store with the same async interface as the IndexedDB store. */
export function createMemoryStore() {
  const m = new Map();
  return {
    async get(path) {
      const v = m.get(path);
      return v ? structuredClone(v) : undefined;
    },
    async put(entry) {
      m.set(entry.path, structuredClone(entry));
    },
    async getAll() {
      return [...m.values()].map((v) => structuredClone(v));
    },
    async delete(path) {
      m.delete(path);
    },
  };
}

export function serializeResult(result) {
  return JSON.stringify(result, null, 2) + '\n';
}

function pinTarget(target) {
  if (!target || !target.owner || !target.repo || !target.branch) {
    throw new Error('enqueue requires target {owner, repo, branch}');
  }
  return { owner: String(target.owner), repo: String(target.repo), branch: String(target.branch) };
}

/** Pure: the queue entry for a finished result, pinned to `target`. */
export function makeQueueEntry(result, { target, now = Date.now() } = {}) {
  return {
    path: resultPath(result),
    session_id: result.session_id,
    mode: result.mode,
    body: serializeResult(result),
    target: pinTarget(target),
    status: 'pending',
    attempts: 0,
    last_error: null,
    created_ms: now,
    updated_ms: now,
    sent_ms: null,
  };
}

/**
 * Pure: everything that must be written atomically when a session finishes
 * (queue entry + local history record + removal of the in-progress session).
 * The app applies it in ONE IndexedDB readwrite transaction (db.js commitFinish).
 */
export function buildFinishCommit(result, { target, now = Date.now(), activeKey = null } = {}) {
  const queue = makeQueueEntry(result, { target, now });
  return {
    queue,
    history: { path: queue.path, sha: null, result, local: true },
    kvDelete: activeKey,
  };
}

/** Add a result to the queue (idempotent). Returns the stored entry. */
export async function enqueueResult(store, result, { target, now = Date.now() } = {}) {
  const entry = makeQueueEntry(result, { target, now });
  const existing = await store.get(entry.path);
  if (existing) return existing;
  await store.put(entry);
  return entry;
}

export async function pendingCount(store) {
  return (await store.getAll()).filter((e) => RETRYABLE.has(e.status)).length;
}

/** User action: permanently drop an unsent entry (never touches sent ones). */
export async function discardEntry(store, path) {
  const e = await store.get(path);
  if (!e || e.status === 'sent') return false;
  await store.delete(path);
  return true;
}

/** User action: explicitly move an unsent entry to a new destination. */
export async function retargetEntry(store, path, target, now = Date.now()) {
  const e = await store.get(path);
  if (!e || !RETRYABLE.has(e.status)) return false;
  e.target = pinTarget(target);
  e.status = 'pending';
  e.last_error = null;
  e.updated_ms = now;
  await store.put(e);
  return true;
}

/** Key-order independent JSON form, so formatting differences don't matter. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** True only when the remote file holds exactly the result we tried to store. */
export function sameContent(remoteText, entryBody) {
  try {
    return canonical(JSON.parse(remoteText)) === canonical(JSON.parse(entryBody));
  } catch {
    return false;
  }
}

let flushing = null;
let rerun = null;

const emptyOut = () => ({ sent: 0, failed: 0, remaining: 0, mismatched: 0, stopped: null });

/**
 * Upload every retryable entry pinned to the client's target.
 * Concurrent calls share one run; a call that arrives while a run is in
 * progress makes that run check the queue again before it resolves.
 * @param {{store:object, client:object|null, online?:boolean, now?:() => number}} p
 * @returns {Promise<{sent:number, failed:number, remaining:number, mismatched:number,
 *   stopped:null|'offline'|'auth'|'no-client'|'public-repo'|'repo'}>}
 */
export function flushQueue(p) {
  if (flushing) {
    rerun = p;
    return flushing;
  }
  flushing = (async () => {
    const total = emptyOut();
    let params = p;
    for (;;) {
      rerun = null;
      const r = await runFlush(params);
      total.sent += r.sent;
      total.failed += r.failed;
      total.remaining = r.remaining;
      total.mismatched = r.mismatched;
      total.stopped = r.stopped;
      if (!rerun || HARD_STOPS.has(r.stopped)) break;
      params = rerun;
    }
    rerun = null;
    return total;
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

async function runFlush({ store, client, online = true, now = () => Date.now() }) {
  const out = emptyOut();
  const target = client ? client.target : null;
  const retryable = async () => (await store.getAll()).filter((e) => RETRYABLE.has(e.status));
  const finish = async () => {
    const left = await retryable();
    out.remaining = left.length;
    out.mismatched = target ? left.filter((e) => !sameTarget(e.target, target)).length : 0;
    return out;
  };

  if (!client) out.stopped = 'no-client';
  else if (!online) out.stopped = 'offline';
  if (out.stopped) return finish();

  const attempted = new Set();
  const nextBatch = async () =>
    (await retryable())
      .filter((e) => !attempted.has(e.path) && sameTarget(e.target, target))
      .sort((a, b) => a.created_ms - b.created_ms);

  let batch = await nextBatch();
  if (!batch.length) return finish();

  // Hard gate: the destination must exist and be private.
  try {
    await client.assertPrivateRepo();
  } catch (e) {
    if (isNetworkError(e)) out.stopped = 'offline';
    else if (e.kind === 'public-repo') out.stopped = 'public-repo';
    else if (e.status === 401 || e.status === 403) out.stopped = 'auth';
    else out.stopped = 'repo';
    return finish();
  }

  // Keep going while new entries keep appearing (e.g. a session finished
  // while we were uploading). Each entry is attempted at most once per run,
  // so persistent HTTP errors cannot loop forever.
  while (batch.length && !out.stopped) {
    for (const entry of batch) {
      attempted.add(entry.path);
      const stop = await sendOne(store, client, entry, out, now);
      if (stop) {
        out.stopped = stop;
        break;
      }
    }
    if (!out.stopped) batch = await nextBatch();
  }
  return finish();
}

/** Upload one entry. Returns a stop reason or null. */
async function sendOne(store, client, entry, out, now) {
  entry.status = 'sending';
  entry.attempts += 1;
  entry.updated_ms = now();
  await store.put(entry);
  try {
    await client.putFile(entry.path, entry.body, `result: ${entry.mode} ${entry.session_id}`);
    await markSent(store, entry, now);
    out.sent++;
    return null;
  } catch (e) {
    if (isNetworkError(e)) {
      entry.status = 'pending';
      entry.last_error = 'offline';
      entry.updated_ms = now();
      await store.put(entry);
      return 'offline';
    }
    if (e.status === 409 || e.status === 422) {
      let remote = null;
      try {
        remote = await client.getFile(entry.path);
      } catch {
        remote = undefined; // unknown: retry later
      }
      if (remote && sameContent(remote.text, entry.body)) {
        await markSent(store, entry, now);
        out.sent++;
        return null;
      }
      entry.status = remote ? 'conflict' : 'failed';
      entry.last_error = remote
        ? 'conflict: a different file already exists at this path (not overwritten)'
        : String(e.message || e).slice(0, 300);
    } else {
      entry.status = 'failed';
      entry.last_error = String(e.message || e).slice(0, 300);
    }
    entry.updated_ms = now();
    await store.put(entry);
    out.failed++;
    if (e.status === 401 || e.status === 403) return 'auth';
    return null;
  }
}

async function markSent(store, entry, now) {
  entry.status = 'sent';
  entry.last_error = null;
  entry.sent_ms = now();
  entry.updated_ms = entry.sent_ms;
  await store.put(entry);
}
