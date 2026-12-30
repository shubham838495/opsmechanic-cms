/* Outlet CMS — service worker: offline app shell + background upload. */
var VERSION = 'om-cms-v17';
var SHELL = ['./', 'index.html', 'styles.css', 'config.js', 'js/core.js', 'js/crop.js', 'js/camera.js', 'js/draft.js', 'js/pdfs.js', 'js/dash.js', 'js/app.js',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

importScripts('config.js', 'js/core.js');

self.addEventListener('install', function (e) {
  // cache: 'reload' skips the browser's HTTP cache, so a new version never stores an old app.js copy.
  e.waitUntil(caches.open(VERSION).then(function (c) {
    return c.addAll(SHELL.map(function (u) { return new Request(u, { cache: 'reload' }); }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

// Same-origin GET: answer from cache instantly, refresh the cache in the background.
self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(caches.open(VERSION).then(function (cache) {
    return cache.match(e.request, { ignoreSearch: true }).then(function (hit) {
      var net = fetch(e.request).then(function (res) {
        if (res.ok) cache.put(e.request, res.clone());
        return res;
      }).catch(function () { return hit || cache.match('./'); });
      return hit || net;
    });
  }));
});

function syncAndTell() {
  return OM.sync.run(false).then(function (summary) {
    return self.clients.matchAll().then(function (clients) {
      clients.forEach(function (c) { c.postMessage({ type: 'synced', summary: summary }); });
      if (summary.offline) throw new Error('Still offline — browser will retry');
    });
  });
}

// Android/Chrome: finishes uploads even after the app is closed.
self.addEventListener('sync', function (e) { if (e.tag === 'om-outbox') e.waitUntil(syncAndTell()); });
self.addEventListener('periodicsync', function (e) { if (e.tag === 'om-outbox') e.waitUntil(syncAndTell()); });
self.addEventListener('message', function (e) { if (e.data === 'sync') e.waitUntil(syncAndTell().catch(function () {})); });
