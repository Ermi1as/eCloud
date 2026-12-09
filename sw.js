// Bookkeeping Ledger + SmartScan + Cloud Files service worker.
// Keep the number in CACHE_NAME equal to APP_BUILD in index.html (the in-app updater reads it).
const CACHE_NAME = 'galmee-v124';
const ASSETS = ['./', './index.html', './scanner.html', './cloud-files.js', './ai-config.js', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE_NAME).then((c) => Promise.all(ASSETS.map((a) => c.add(a).catch(() => {})))));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== 'galmee-widget-v1').map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network first, cache fallback (same-origin GET only). Supabase / CDN / API calls are never cached.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/sw.js') || url.pathname.endsWith('changelog.json')) return;
  e.respondWith(
    fetch(req).then((res) => {
      if (res && res.status === 200 && !url.search.includes('_u=')) {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html')))
  );
});

async function pingClients(type) {
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  list.forEach((c) => c.postMessage({ type }));
}

// Background sync / periodic refresh -> ask the open app to run its cloud sync
self.addEventListener('sync', (e) => { if (e.tag === 'galmee-sync') e.waitUntil(pingClients('RUN_SYNC')); });
self.addEventListener('periodicsync', (e) => { if (e.tag === 'galmee-refresh') e.waitUntil(pingClients('RUN_SYNC')); });

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ('focus' in c) return c.focus(); }
    return self.clients.openWindow('./index.html');
  }));
});
