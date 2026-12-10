// Cloud Vault service worker. Keep the number in CACHE_NAME equal to the app-build meta tag in index.html.
const CACHE_NAME = 'vault-v137';
const ASSETS = ['./', './index.html', './app.css', './config.js', './ui.js', './auth.js', './vault.js', './scan.js', './settings.js', './app.js', './scanner.html', './ai-config.js', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE_NAME).then((c) => Promise.all(ASSETS.map((a) => c.add(new Request(a, { cache: 'reload' })).catch(() => {})))));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== 'vault-libs').map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network first, cache fallback. Same-origin GET only; Supabase / API calls are never cached.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const fromCache = (name, opts) => caches.open(name).then((c) => c.match(req, opts).then((hit) => hit || fetch(req).then((res) => {
    if (res && res.status === 200) c.put(req, res.clone()).catch(() => {});
    return res;
  })));
  if (url.hostname === 'cdn.jsdelivr.net' && req.mode === 'cors') { e.respondWith(fromCache('vault-libs')); return; }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/scanner.html')) { e.respondWith(fromCache(CACHE_NAME, { ignoreSearch: true })); return; }
  if (url.pathname.endsWith('/sw.js')) return;
  e.respondWith(
    fetch(req).then((res) => {
      if (res && res.status === 200 && !url.search.includes('check=')) {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html')))
  );
});

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});
