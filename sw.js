/* 오프라인 캐시: 앱 파일을 미리 저장. 온라인이면 새 버전을 받아 갱신(stale-while-revalidate) */
const VERSION = 'holdem-v1';
const FILES = [
  './', 'index.html', 'work.html', 'tools.html', 'manifest.webmanifest',
  'css/style.css', 'css/work.css', 'css/tools.css',
  'js/cards.js', 'js/evaluator.js', 'js/ranges.js', 'js/equity.js', 'js/engine.js', 'js/strategy.js',
  'js/guide.js', 'js/review.js', 'js/app.js', 'js/work.js', 'js/tools.js', 'js/data/pf-equity.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-512-maskable.png',
];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.open(VERSION).then(async (cache) => {
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    const res = await net;
    return res || new Response('오프라인', { status: 503 });
  }));
});
