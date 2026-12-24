// ProjectInbox Progressive Web App Service Worker
const CACHE_NAME = 'projectinbox-shell-v2';

const STATIC_PRECACHE = [
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_PRECACHE).catch(() => {
        // Soft fail if any asset not found during install
      });
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never cache API or auth endpoints
  if (url.pathname.startsWith('/api/') || url.pathname === '/login' || url.pathname === '/logout') {
    return;
  }

  // Navigation requests: Network-First with cached shell fallback
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          // Never cache redirected /login responses or non-root paths as the '/' shell
          if (response && response.status === 200 && !response.redirected) {
            const responsePath = new URL(response.url || request.url).pathname;
            if (responsePath === '/') {
              const copy = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put('/', copy));
            }
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match('/');
          if (cached) return cached;
          return new Response('Offline - Connect to network to view ProjectInbox', {
            headers: { 'Content-Type': 'text/plain' },
          });
        })
    );
    return;
  }

  // Static assets (hashed JS, CSS, fonts, icons): Cache-First
  const isStatic =
    url.pathname.startsWith('/assets/') ||
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com' ||
    STATIC_PRECACHE.includes(url.pathname);

  if (isStatic) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((networkResponse) => {
          if (networkResponse && (networkResponse.status === 200 || networkResponse.type === 'opaque')) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return networkResponse;
        });
      })
    );
    return;
  }
});

// Push Notifications
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'New mail', body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'New mail';
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || '',
    tag: data.tag || data.threadId || 'mail',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    renotify: true,
    data: { url: data.url || '/', threadId: data.threadId || '' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const payload = event.notification.data || {};
  let parsedTarget;
  try {
    parsedTarget = new URL(payload.url || '/', self.location.origin);
  } catch {
    parsedTarget = new URL('/', self.location.origin);
  }
  const target = parsedTarget.origin === self.location.origin ? parsedTarget.href : new URL('/', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find((client) => new URL(client.url).origin === self.location.origin);
    if (existing) {
      await existing.focus();
      if (payload.threadId) {
        existing.postMessage({ type: 'open-thread', threadId: payload.threadId });
        return;
      }
      if (typeof existing.navigate === 'function') {
        await existing.navigate(target);
      }
      return;
    }
    await self.clients.openWindow(target);
  })());
});
