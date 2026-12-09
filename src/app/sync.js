// Pull bank / keys / results from the private repo into IndexedDB.
// The logic (and its safety rules) lives in ../logic/repo-sync.js; every
// local write happens in the single commitSync() transaction at the end.

import { syncRepo } from '../logic/repo-sync.js';
import { kv, historyStore, commitSync } from './db.js';

export function syncAll(client) {
  return syncRepo({ client, kv, history: historyStore, commit: commitSync });
}
