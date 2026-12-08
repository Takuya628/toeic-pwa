// Pull bank / keys / results from the private repo into IndexedDB.
// Files are content-addressed by GitHub `sha`, so unchanged files are skipped.

import { parsePart5Bank } from '../logic/jsonl.js';
import { kv, historyStore } from './db.js';

const BANK_PATH = 'bank/part5.jsonl';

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

export async function syncAll(client) {
  const report = { bank: null, bankErrors: 0, keys: 0, newResults: 0 };

  // --- bank ---------------------------------------------------------------
  const bankDir = await client.listDir('bank');
  const bankEntry = bankDir.find((f) => f.path === BANK_PATH);
  const cachedBank = await kv.get('bank');
  if (!bankEntry) {
    await kv.set('bank', { items: [], sha: null, errors: [], synced_ms: Date.now() });
    report.bank = 0;
  } else if (!cachedBank || cachedBank.sha !== bankEntry.sha) {
    const f = await client.getFile(BANK_PATH);
    const parsed = parsePart5Bank(f ? f.text : '');
    await kv.set('bank', { items: parsed.items, sha: f ? f.sha : null, errors: parsed.errors.slice(0, 50), synced_ms: Date.now() });
    report.bank = parsed.items.length;
    report.bankErrors = parsed.errors.length;
  } else {
    report.bank = cachedBank.items.length;
    report.bankErrors = (cachedBank.errors || []).length;
  }

  // --- keys ---------------------------------------------------------------
  const keyFiles = (await client.listDir('keys')).filter((f) => f.type === 'file' && f.name.endsWith('.json'));
  const cachedKeys = (await kv.get('keys')) || {};
  const nextKeys = {};
  await mapLimit(keyFiles, 4, async (f) => {
    const old = Object.values(cachedKeys).find((k) => k.path === f.path);
    if (old && old.sha === f.sha) {
      nextKeys[old.key.test_id] = old;
      return;
    }
    const file = await client.getFile(f.path);
    if (!file) return;
    try {
      const key = JSON.parse(file.text);
      const testId = key.test_id || f.name.replace(/\.json$/, '');
      nextKeys[testId] = { path: f.path, sha: file.sha, key: { ...key, test_id: testId } };
    } catch {
      /* skip malformed key file */
    }
  });
  await kv.set('keys', nextKeys);
  report.keys = Object.keys(nextKeys).length;

  // --- results (immutable: fetch only paths we don't have) ----------------
  const resultFiles = (await client.listDir('results')).filter((f) => f.type === 'file' && f.name.endsWith('.json'));
  const known = new Set(await historyStore.getAllKeys());
  const missing = resultFiles.filter((f) => !known.has(f.path));
  await mapLimit(missing, 4, async (f) => {
    const file = await client.getFile(f.path);
    if (!file) return;
    try {
      await historyStore.put({ path: f.path, sha: file.sha, result: JSON.parse(file.text), local: false });
      report.newResults++;
    } catch {
      /* skip malformed result */
    }
  });

  await kv.set('last_sync', { ms: Date.now(), report });
  return report;
}
