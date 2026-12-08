// Pull bank / keys / results from the private repo into IndexedDB.
// The logic (and its safety rules) lives in ../logic/repo-sync.js.

import { syncRepo } from '../logic/repo-sync.js';
import { kv, historyStore } from './db.js';

export function syncAll(client) {
  return syncRepo({ client, kv, history: historyStore });
}
