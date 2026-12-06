// Service worker: lets the game be installed as a home-screen app and open without a connection.
//
// - The page itself is fetched fresh whenever there is a connection (so an update shows on the next
//   launch), and comes from the cache when there isn't.
// - The page's own files (songs.js, worker.js, icons) and the audio engine's scripts are served from the
//   cache and refreshed in the background.
// - Everything else passes straight through: song previews and artwork (never stored, see the README),
//   Apple/Deezer lookups, and the separation model, which worker.js already keeps in its own cache.

const SHELL = 'bandle-shell-v1';
const KEEP = [SHELL, 'unmix-model'];  // unmix-model is worker.js's cache of the 180 MB model: never delete it
const CACHED_HOSTS = ['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

// Cache the page and the exact song list and worker it points at, so the first offline launch works.
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    const page = await fetch('./', { cache: 'no-cache' });
    const html = await page.clone().text();
    await cache.put('./', page);
    const extra = [...html.matchAll(/src="(songs\.js\?v=\w+)"|new Worker\('(worker\.js\?v=\w+)'/g)].map(m => m[1] || m[2]);
    await cache.addAll(['manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', ...extra]);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (!KEEP.includes(key)) await caches.delete(key);
    await self.clients.claim();
  })());
});

// Keep one copy of each versioned file (songs.js?v=..., worker.js?v=...): a new version replaces the old.
async function store(cache, request, response) {
  const url = new URL(request.url);
  if (url.origin === location.origin && url.search) {
    for (const old of await cache.keys()) {
      const o = new URL(old.url);
      if (o.pathname === url.pathname && o.search !== url.search) await cache.delete(old);
    }
  }
  await cache.put(request, response);
}

self.addEventListener('fetch', event => {
  const { request } = event, url = new URL(request.url);
  if (request.method !== 'GET') return;

  if (request.mode === 'navigate' && url.origin === location.origin) {  // the page: network first
    event.respondWith((async () => {
      const cache = await caches.open(SHELL);
      try {
        const fresh = await fetch(request);
        if (fresh.ok) await cache.put('./', fresh.clone());
        return fresh;
      } catch {
        return (await cache.match('./')) || Response.error();
      }
    })());
    return;
  }

  const ours = url.origin === location.origin && !url.pathname.endsWith('/sw.js');
  if (!ours && !CACHED_HOSTS.includes(url.hostname)) return;  // previews, artwork, lookups, the model

  event.respondWith((async () => {  // from the cache, refreshed in the background
    const cache = await caches.open(SHELL);
    const hit = await cache.match(request);
    const refresh = fetch(request).then(async res => {
      if (res.ok && res.type !== 'opaque') await store(cache, request, res.clone());
      return res;
    });
    if (hit) { event.waitUntil(refresh.catch(() => {})); return hit; }
    return refresh;
  })());
});
