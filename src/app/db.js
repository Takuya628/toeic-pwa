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
