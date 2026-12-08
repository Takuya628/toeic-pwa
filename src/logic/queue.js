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
// Idempotency:
//   - enqueue() is keyed by path (results/<date>-<session_id>.json): a second
//     enqueue of the same session is a no-op.
//   - Uploads never send `sha`, so GitHub refuses to overwrite an existing file
//     (422). On 409/422 we read the remote file: if it is the same session the
//     earlier upload already succeeded (lost response) and we mark it `sent`.

import { isNetworkError } from './github.js';
import { resultPath } from './ids.js';

export const RETRYABLE = new Set(['pending', 'sending', 'failed']);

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
  };
}

export function serializeResult(result) {
  return JSON.stringify(result, null, 2) + '\n';
}

/** Add a result to the queue (idempotent). Returns the stored entry. */
export async function enqueueResult(store, result, now = Date.now()) {
  const path = resultPath(result);
  const existing = await store.get(path);
  if (existing) return existing;
  const entry = {
    path,
    session_id: result.session_id,
    mode: result.mode,
    body: serializeResult(result),
    status: 'pending',
    attempts: 0,
    last_error: null,
    created_ms: now,
    updated_ms: now,
    sent_ms: null,
  };
  await store.put(entry);
  return entry;
}

export async function pendingCount(store) {
  return (await store.getAll()).filter((e) => RETRYABLE.has(e.status)).length;
}

function sameSession(remoteText, entry) {
  try {
    return JSON.parse(remoteText).session_id === entry.session_id;
  } catch {
    return false;
  }
}

let flushing = null;

/**
 * Upload every retryable entry. Concurrent calls share one run.
 * @param {{store:object, client:object|null, online?:boolean, now?:() => number}} p
 * @returns {Promise<{sent:number, failed:number, remaining:number, stopped:null|'offline'|'auth'|'no-client'}>}
 */
export function flushQueue(p) {
  if (flushing) return flushing;
  flushing = runFlush(p).finally(() => {
    flushing = null;
  });
  return flushing;
}

async function runFlush({ store, client, online = true, now = () => Date.now() }) {
  const out = { sent: 0, failed: 0, remaining: 0, stopped: null };
  const all = (await store.getAll()).filter((e) => RETRYABLE.has(e.status)).sort((a, b) => a.created_ms - b.created_ms);
  if (!client) out.stopped = 'no-client';
  else if (!online) out.stopped = 'offline';
  if (out.stopped) {
    out.remaining = all.length;
    return out;
  }
  for (const entry of all) {
    entry.status = 'sending';
    entry.attempts += 1;
    entry.updated_ms = now();
    await store.put(entry);
    try {
      await client.putFile(entry.path, entry.body, `result: ${entry.mode} ${entry.session_id}`);
      await markSent(store, entry, now);
      out.sent++;
    } catch (e) {
      if (isNetworkError(e)) {
        entry.status = 'pending';
        entry.last_error = 'offline';
        entry.updated_ms = now();
        await store.put(entry);
        out.stopped = 'offline';
        break;
      }
      if (e.status === 409 || e.status === 422) {
        let remote = null;
        try {
          remote = await client.getFile(entry.path);
        } catch (e2) {
          remote = undefined; // unknown: retry later
        }
        if (remote && sameSession(remote.text, entry)) {
          await markSent(store, entry, now);
          out.sent++;
          continue;
        }
        entry.status = remote ? 'conflict' : 'failed';
      } else {
        entry.status = 'failed';
      }
      entry.last_error = String(e.message || e).slice(0, 300);
      entry.updated_ms = now();
      await store.put(entry);
      out.failed++;
      if (e.status === 401 || e.status === 403) {
        out.stopped = 'auth';
        break;
      }
    }
  }
  out.remaining = (await store.getAll()).filter((e) => RETRYABLE.has(e.status)).length;
  return out;
}

async function markSent(store, entry, now) {
  entry.status = 'sent';
  entry.last_error = null;
  entry.sent_ms = now();
  entry.updated_ms = entry.sent_ms;
  await store.put(entry);
}
