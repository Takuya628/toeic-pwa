// Tiny promise wrapper around IndexedDB (no dependencies).
//   kv       : settings, cached bank, keys, active sessions ...
//   history  : downloaded/local results  { path, sha, result, local }
//   queue    : upload queue entries      { path, status, body, ... }

const DB_NAME = 'toeic-pwa';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('history')) db.createObjectStore('history', { keyPath: 'path' });
      if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'path' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function run(storeName, mode, fn) {
  return open().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const req = fn(tx.objectStore(storeName));
        tx.oncomplete = () => resolve(req ? req.result : undefined);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

export const kv = {
  get: (key) => run('kv', 'readonly', (s) => s.get(key)),
  set: (key, value) => run('kv', 'readwrite', (s) => s.put(value, key)),
  del: (key) => run('kv', 'readwrite', (s) => s.delete(key)),
};

/** Same async interface as createMemoryStore() in logic/queue.js. */
export function objectStore(name) {
  return {
    get: (key) => run(name, 'readonly', (s) => s.get(key)),
    put: (value) => run(name, 'readwrite', (s) => s.put(value)),
    getAll: () => run(name, 'readonly', (s) => s.getAll()),
    getAllKeys: () => run(name, 'readonly', (s) => s.getAllKeys()),
    delete: (key) => run(name, 'readwrite', (s) => s.delete(key)),
    /**
     * Atomic read-modify-write in ONE readwrite transaction (see the store
     * contract in logic/queue.js): `fn(current)` runs synchronously on the
     * latest record and returns {put?, del?, result}; resolves with `result`.
     */
    update: (key, fn) =>
      open().then(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(name, 'readwrite');
            const s = tx.objectStore(name);
            let out;
            const g = s.get(key);
            g.onsuccess = () => {
              try {
                const d = fn(g.result) || {};
                out = d.result;
                if (d.del) s.delete(key);
                else if (d.put !== undefined) s.put(d.put);
              } catch (e) {
                reject(e);
                tx.abort();
              }
            };
            tx.oncomplete = () => resolve(out);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
          }),
      ),
  };
}

export const historyStore = objectStore('history');
export const queueStore = objectStore('queue');

/**
 * Atomically persist a finished session (see buildFinishCommit in
 * logic/queue.js): queue entry (only if not already queued) + local history
 * record + removal of the in-progress session, in ONE readwrite transaction.
 * If the app dies before it commits, nothing is written and the in-progress
 * session can be resumed and finished again.
 */
export function commitFinish({ queue, history, kvDelete }) {
  return open().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(['queue', 'history', 'kv'], 'readwrite');
        const q = tx.objectStore('queue');
        const existing = q.get(queue.path);
        existing.onsuccess = () => {
          if (!existing.result) q.put(queue);
        };
        tx.objectStore('history').put(history);
        if (kvDelete) tx.objectStore('kv').delete(kvDelete);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

/**
 * Atomically apply a finished repository sync (see logic/repo-sync.js):
 * every kv value (bank / keys / last_sync) and every newly downloaded result
 * is written in ONE readwrite transaction over ['kv', 'history'], so a crash
 * or error leaves the previous cache completely untouched. History is
 * append-only: a record that already exists (e.g. a local one) is kept.
 */
export function commitSync({ kv: kvValues = {}, history = [] }) {
  return open().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(['kv', 'history'], 'readwrite');
        const k = tx.objectStore('kv');
        for (const [key, value] of Object.entries(kvValues)) k.put(value, key);
        const hs = tx.objectStore('history');
        for (const rec of history) {
          const existing = hs.get(rec.path);
          existing.onsuccess = () => {
            if (!existing.result) hs.put(rec);
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}
