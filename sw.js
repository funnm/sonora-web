const CACHE_NAME = 'sonora-pwa-v3';
const CACHE_PREFIX = 'sonora-pwa-';

const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './db.js',
  './id3.js',
  './manifest.webmanifest',
  './instalar.html',
  './icon-180.png',
  './icon-512.png',
];

async function cleanResponse(response) {
  if (!response || !response.redirected) return response;
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function precacheShell() {
  const cache = await caches.open(CACHE_NAME);
  await Promise.all(
    APP_SHELL.map(async (asset) => {
      try {
        const req = new Request(asset, { cache: 'reload' });
        const res = await fetch(req);
        if (res && res.ok) {
          const cleaned = await cleanResponse(res);
          await cache.put(asset, cleaned);
        }
      } catch {
        // Ignore individual asset failure during install so offline shell still activates
      }
    })
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (
    url.pathname.endsWith('.mobileconfig') ||
    url.pathname.includes('/api/') ||
    url.pathname.includes('/pc-music/')
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        let cached = await cache.match(request, { ignoreSearch: true });
        if (!cached) {
          cached = url.pathname.endsWith('instalar.html')
            ? await cache.match('./instalar.html')
            : await cache.match('./index.html');
        }
        if (!cached) {
          cached = await cache.match('./index.html');
        }

        if (cached) {
          event.waitUntil(
            fetch(request)
              .then(async (res) => {
                if (res && res.ok) {
                  const cleaned = await cleanResponse(res.clone());
                  await cache.put(request, cleaned);
                }
              })
              .catch(() => {})
          );
          return cached;
        }

        try {
          const res = await fetch(request);
          if (res && res.ok) {
            const cleaned = await cleanResponse(res.clone());
            await cache.put(request, cleaned.clone());
            return res.redirected ? cleaned : res;
          }
          return res;
        } catch {
          const fallback = await cache.match('./index.html');
          return fallback || new Response('Sin conexión', { status: 503 });
        }
      })()
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;

      try {
        const res = await fetch(request);
        if (res && res.ok) {
          const cleaned = await cleanResponse(res.clone());
          await cache.put(request, cleaned.clone());
          return res.redirected ? cleaned : res;
        }
        return res;
      } catch {
        return new Response('', { status: 503 });
      }
    })()
  );
});
