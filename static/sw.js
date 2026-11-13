// 앱 셸을 캐시해 설치형(PWA)으로 동작하게 한다. /api 는 캐시하지 않는다.
const CACHE = 'scmview-v1';
const SHELL = [
  './', 'index.html', 'app.js', 'app.css', 'theme.css', 'tailwind.css', 'fonts.css',
  'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// 네트워크 우선: 서버가 켜져 있으면 항상 최신 파일, 꺼져 있으면 캐시로 셸만 띄운다.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  e.respondWith(
    fetch(e.request).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request).then(hit => hit || Response.error())));
});
