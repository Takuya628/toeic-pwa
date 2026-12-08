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
// Entries left in `sending` by a dead run (app killed mid-upload) are reset to
// `pending` at the start of the next run.
//
// Claiming (no stale writes):
//   The batch list is only a hint. Right before each PUT the entry is re-read
//   from storage and, in ONE atomic read-modify-write (`store.update`), checked
//   to still exist, still be retryable and still be pinned to this run's target,
//   and moved to `sending` with a fresh `claim_id`. Deleted / re-targeted
//   entries are skipped. Every later status change again re-reads the record
//   and only applies while it is still OUR claim, so a deleted entry is never
//   resurrected. While an entry is `sending`, discardEntry() / retargetEntry()
//   refuse to touch it (reason 'sending').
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

/**
 * Simple Map-backed store with the same async interface as the IndexedDB store.
 * `update(key, fn)` is the atomic read-modify-write primitive: `fn(current)`
 * runs synchronously on the latest record (or undefined) and returns
 * `{put?: entry, del?: true, result?: any}`; update() resolves with `result`.
 */
export function createMemoryStore() {
  const m = new Map();
  return {
    async update(path, fn) {
      const cur = m.get(path);
      const d = fn(cur ? structuredClone(cur) : undefined) || {};
      if (d.del) m.delete(path);
      else if (d.put !== undefined) m.set(path, structuredClone(d.put));
      return d.result;
    },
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

/** Paths claimed (status `sending`) by the upload run in THIS process. */
const activeClaims = new Set();
let claimSeq = 0;

/** True while this process is uploading the entry. */
export function isSending(path) {
  return activeClaims.has(path);
}

/**
 * User action: permanently drop an unsent entry (never touches sent ones,
 * never one that is being uploaded).
 * @returns {Promise<{ok:boolean, reason:null|'missing'|'sent'|'sending'}>}
 */
export async function discardEntry(store, path) {
  if (activeClaims.has(path)) return { ok: false, reason: 'sending' };
  return store.update(path, (e) => {
    if (!e) return { result: { ok: false, reason: 'missing' } };
    if (e.status === 'sent') return { result: { ok: false, reason: 'sent' } };
    if (e.status === 'sending') return { result: { ok: false, reason: 'sending' } };
    return { del: true, result: { ok: true, reason: null } };
  });
}

/**
 * User action: explicitly move an unsent entry to a new destination
 * (refused while it is being uploaded).
 * @returns {Promise<{ok:boolean, reason:null|'missing'|'sent'|'sending'|'not-retryable'}>}
 */
export async function retargetEntry(store, path, target, now = Date.now()) {
  const pinned = pinTarget(target);
  if (activeClaims.has(path)) return { ok: false, reason: 'sending' };
  return store.update(path, (e) => {
    if (!e) return { result: { ok: false, reason: 'missing' } };
    if (e.status === 'sending') return { result: { ok: false, reason: 'sending' } };
    if (!RETRYABLE.has(e.status)) return { result: { ok: false, reason: e.status === 'sent' ? 'sent' : 'not-retryable' } };
    return {
      put: { ...e, target: pinned, status: 'pending', last_error: null, updated_ms: now },
      result: { ok: true, reason: null },
    };
  });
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

/** Reset `sending` entries no live run in this process owns (app was killed). */
async function recoverStale(store, now) {
  for (const e of await store.getAll()) {
    if (e.status !== 'sending' || activeClaims.has(e.path)) continue;
    await store.update(e.path, (cur) =>
      cur && cur.status === 'sending' && !activeClaims.has(cur.path)
        ? { put: { ...cur, status: 'pending', claim_id: null, updated_ms: now() } }
        : null,
    );
  }
}

async function runFlush({ store, client, online = true, now = () => Date.now() }) {
  const out = emptyOut();
  const target = client ? client.target : null;
  await recoverStale(store, now);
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
      const stop = await sendOne(store, client, entry.path, out, now);
      if (stop) {
        out.stopped = stop;
        break;
      }
    }
    if (!out.stopped) batch = await nextBatch();
  }
  return finish();
}

/**
 * Atomically claim `path` for upload: re-read the latest record and move it to
 * `sending` only if it still exists, is retryable and is pinned to `target`.
 * Returns the claimed entry, or null when it must be skipped.
 */
async function claim(store, path, target, now) {
  if (activeClaims.has(path)) return null;
  const claimId = `${Date.now().toString(36)}-${++claimSeq}`;
  const claimed = await store.update(path, (cur) => {
    if (!cur || !RETRYABLE.has(cur.status) || cur.status === 'sending') return null;
    if (!sameTarget(cur.target, target)) return null;
    const next = { ...cur, status: 'sending', attempts: (cur.attempts || 0) + 1, claim_id: claimId, updated_ms: now() };
    return { put: next, result: next };
  });
  if (claimed) activeClaims.add(path);
  return claimed || null;
}

/**
 * Apply `patch` only while the stored record is still our claim
 * (same path, `sending`, same claim_id). Never re-creates a deleted entry.
 */
function settle(store, entry, patch) {
  return store.update(entry.path, (cur) => {
    if (!cur || cur.status !== 'sending' || cur.claim_id !== entry.claim_id) return { result: false };
    return { put: { ...cur, ...patch, claim_id: null }, result: true };
  });
}

/** Upload one entry. Returns a stop reason or null. */
async function sendOne(store, client, path, out, now) {
  const entry = await claim(store, path, client.target, now);
  if (!entry) return null; // deleted, re-targeted or no longer retryable: skip
  try {
    return await upload(store, client, entry, out, now);
  } finally {
    activeClaims.delete(path);
  }
}

async function upload(store, client, entry, out, now) {
  const fail = async (status, message) => {
    await settle(store, entry, { status, last_error: String(message).slice(0, 300), updated_ms: now() });
  };
  // Same stop rules for the PUT and for the 409/422 reconciliation GET.
  const stopFor = async (e) => {
    if (isNetworkError(e)) {
      await settle(store, entry, { status: 'pending', last_error: 'offline', updated_ms: now() });
      return 'offline';
    }
    await fail('failed', e.message || e);
    out.failed++;
    return e.status === 401 || e.status === 403 ? 'auth' : null;
  };
  try {
    await client.putFile(entry.path, entry.body, `result: ${entry.mode} ${entry.session_id}`);
  } catch (e) {
    if (isNetworkError(e) || (e.status !== 409 && e.status !== 422)) return stopFor(e);
    // 409/422: something is already stored at this path. Read it back.
    let remote;
    try {
      remote = await client.getFile(entry.path);
    } catch (e2) {
      return stopFor(e2); // 401/403 -> 'auth', network -> 'offline': stop the run
    }
    if (remote && sameContent(remote.text, entry.body)) {
      await markSent(store, entry, now);
      out.sent++;
      return null;
    }
    if (remote) await fail('conflict', 'conflict: a different file already exists at this path (not overwritten)');
    else await fail('failed', e.message || e);
    out.failed++;
    return null;
  }
  await markSent(store, entry, now);
  out.sent++;
  return null;
}

async function markSent(store, entry, now) {
  const t = now();
  await settle(store, entry, { status: 'sent', last_error: null, sent_ms: t, updated_ms: t });
}
