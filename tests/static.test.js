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
