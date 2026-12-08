// Static guards for GitHub Pages sub-path hosting and iOS PWA constraints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

function walk(dir) {
  return readdirSync(join(ROOT, dir)).flatMap((n) => {
    const p = join(dir, n);
    return statSync(join(ROOT, p)).isDirectory() ? walk(p) : [p];
  });
}

const appJs = walk('src').filter((p) => p.endsWith('.js'));

test('no root-absolute URLs (app must work under /toeic-pwa/)', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /(href|src)="\/(?!\/)/);
  const manifest = JSON.parse(read('manifest.webmanifest'));
  for (const v of [manifest.start_url, manifest.scope, manifest.id, ...manifest.icons.map((i) => i.src)]) {
    assert.ok(v.startsWith('./'), `manifest value must be relative: ${v}`);
  }
  for (const f of ['sw.js', ...appJs]) {
    const src = read(f);
    assert.doesNotMatch(src, /register\(\s*['"]\//, `${f}: SW must be registered relatively`);
    assert.doesNotMatch(src, /from\s+['"]\//, `${f}: imports must be relative`);
    assert.doesNotMatch(src, /['"]\/(sw\.js|manifest\.webmanifest|index\.html|css\/|icons\/|src\/)/, `${f}: absolute asset path`);
  }
});

test('service worker precaches every app file that exists', () => {
  const sw = read('sw.js');
  const shell = [...sw.matchAll(/'\.\/([^']*)'/g)].map((m) => m[1]).filter(Boolean);
  for (const p of shell) assert.ok(existsSync(join(ROOT, p)), `precached file missing: ${p}`);
  for (const p of appJs) assert.ok(shell.includes(relative(ROOT, join(ROOT, p))), `not precached: ${p}`);
  assert.match(sw, /url\.origin !== self\.location\.origin\) return/, 'cross-origin (GitHub API) must not be cached');
});

test('iOS PWA meta tags are present', () => {
  const html = read('index.html');
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /apple-mobile-web-app-capable/);
  assert.match(html, /apple-touch-icon/);
  assert.match(read('css/app.css'), /env\(safe-area-inset-bottom/);
  assert.match(read('css/app.css'), /prefers-color-scheme: dark/);
});

test('no alert()/confirm()/prompt() and no console logging in app code', () => {
  for (const f of appJs) {
    const src = read(f);
    assert.doesNotMatch(src, /\b(alert|confirm|prompt)\(/, `${f} uses a blocking dialog`);
    assert.doesNotMatch(src, /console\.(log|info|debug)\(/, `${f} logs to console`);
  }
});

// R1-04 / R1-07 / R1-08 wiring in the app shell (not unit-testable without a DOM / IndexedDB).
test('app wiring: freeze check, idempotent finish, closing stale modals, atomic commit', () => {
  const main = read('src/app/main.js');
  const db = read('src/app/db.js');
  // drill timers promise regular heartbeats so stop() can detect freezes
  assert.equal((main.match(/new QuestionTimer\(\{ expectHeartbeat: true \}\)/g) || []).length, 2);
  // finishers run once per session
  assert.match(main, /async function finishDrill\(\) \{\s*const d = S\.drill;[\s\S]{0,120}if \(!d \|\| d\.finishing\) return;\s*d\.finishing = true;/);
  assert.match(main, /async function finishMs\(\) \{\s*const ms = S\.ms;[\s\S]{0,80}if \(!ms \|\| ms\.finishing\) return;\s*ms\.finishing = true;/);
  // the deadline dialog closes any open confirmation first
  assert.match(main, /async function deadlineFlow\(\) \{[\s\S]{0,400}closeAllModals\(\);[\s\S]{0,40}const v = await showModal/);
  assert.match(main, /if \(v === 'yes' && S\.ms === ms && !ms\.finishing\) finishMs\(\);/);
  // queue + history + active session are written in one transaction, never separately
  assert.match(db, /db\.transaction\(\['queue', 'history', 'kv'\], 'readwrite'\)/);
  assert.equal((main.match(/commitFinish\(buildFinishCommit\(/g) || []).length, 2);
  assert.doesNotMatch(main, /enqueueResult\(/);
  assert.doesNotMatch(main, /historyStore\.put\(/);
});

test('ui: closeAllModals resolves every open modal', () => {
  const ui = read('src/app/ui.js');
  assert.match(ui, /export function closeAllModals\(\)/);
  assert.match(ui, /openModals\.add\(close\)/);
  assert.match(ui, /openModals\.delete\(close\)/);
});
