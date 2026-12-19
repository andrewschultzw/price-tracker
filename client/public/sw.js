// client/public/sw.js
// Plain JS — not bundled by Vite. Served directly at /sw.js with root scope.

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', e => {
  e.waitUntil(self.clients.claim());
});

self.addEventListener('push', e => {
  let payload = {};
  try { payload = e.data ? e.data.json() : {}; }
  catch { payload = { title: 'Price Tracker', body: (e.data && e.data.text()) || '' }; }
  e.waitUntil(self.registration.showNotification(payload.title || 'Price Tracker', {
    body: payload.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-72.png',
    data: { url: payload.url || '/' },
    tag: payload.tag,
  }));
});

// A push's link always opens on this app's own origin: only its path,
// query and hash are kept (as a path), so a push can never open another
// site. The server's links are all this app's pages, e.g. /tracker/12 or
// the absolute https://<app>/buy/<token> link.
function sameOriginUrl(raw) {
  try {
    const u = new URL(raw || '/', self.location.origin);
    // One leading slash: "//host/x" would be read as another site.
    const out = '/' + u.pathname.replace(/^\/+/, '') + u.search + u.hash;
    // Check the result itself: some links keep characters in the path that
    // the browser reads as another host. Keep it only if it resolves here.
    return new URL(out, self.location.origin).origin === self.location.origin ? out : '/';
  } catch {
    return '/';
  }
}

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = sameOriginUrl(e.notification.data && e.notification.data.url);
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.location.origin)) {
        await w.focus();
        w.postMessage({ type: 'navigate', url });
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
