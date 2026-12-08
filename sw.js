// Service worker: offline app shell.
// - Same-origin GET requests: cache-first, refreshed in the background.
// - Cross-origin (api.github.com etc.): NOT intercepted -> never cached,
//   so private bank data / tokens never end up in Cache Storage.
// Paths are relative to this file, so the app works under /toeic-pwa/.

const VERSION = 'v2';
const CACHE = `toeic-pwa-${VERSION}`;
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './src/app/main.js',
  './src/app/db.js',
  './src/app/sync.js',
  './src/app/ui.js',
  './src/app/demo.js',
  './src/logic/base64.js',
  './src/logic/drill.js',
  './src/logic/github.js',
  './src/logic/ids.js',
  './src/logic/jsonl.js',
  './src/logic/marksheet.js',
  './src/logic/queue.js',
  './src/logic/repo-sync.js',
  './src/logic/timer.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL.map((p) => new Request(p, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('toeic-pwa-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // GitHub API etc.: network only
  const isNav = req.mode === 'navigate';
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const key = isNav ? './index.html' : req;
      const cached = await cache.match(key, { ignoreSearch: isNav });
      const network = fetch(req)
        .then((res) => {
          if (res && res.ok && res.type === 'basic') cache.put(key, res.clone());
          return res;
        })
        .catch(() => null);
      if (cached) {
        event.waitUntil(network);
        return cached;
      }
      const res = await network;
      return res || new Response('offline', { status: 503, statusText: 'offline' });
    }),
  );
});
