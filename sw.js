/* 오프라인 캐시: 앱 파일을 미리 저장. 온라인이면 항상 최신 파일(network-first), 오프라인이면 캐시 */
const VERSION = 'holdem-v4';
const FILES = [
  './', 'index.html', 'work.html', 'tools.html', 'online.html', 'profile.html', 'manifest.webmanifest',
  'css/style.css', 'css/work.css', 'css/tools.css', 'css/online.css', 'css/profile.css', 'css/work-skin.css',
  'js/cards.js', 'js/evaluator.js', 'js/ranges.js', 'js/equity.js', 'js/engine.js', 'js/strategy.js',
  'js/guide.js', 'js/review.js', 'js/app.js', 'js/work.js', 'js/tools.js', 'js/data/pf-equity.js',
  'js/online.js', 'js/online-config.js', 'js/net.js', 'js/profile.js', 'js/worksheet.js',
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
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.endsWith('/health')) return;
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || new Response('오프라인', { status: 503 })))
  );
});
