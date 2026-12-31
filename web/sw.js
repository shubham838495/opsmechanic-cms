/* Outlet CMS — service worker: offline app shell + background upload. */
var VERSION = 'om-cms-v22';
var SHELL = ['./', 'index.html', 'styles.css', 'config.js', 'js/core.js', 'js/crop.js', 'js/camera.js', 'js/draft.js', 'js/pdfs.js', 'js/stock.js', 'js/dash.js', 'js/app.js',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

importScripts('config.js?v=' + VERSION, 'js/core.js?v=' + VERSION);

/*
 * The app files of one VERSION always travel together: they are downloaded as a set, kept as a set and
 * served as a set. Nothing refreshes a single file, so a phone never runs a new app.js with an old index.html.
 * A new version waits until the page says it is a safe moment (message 'skipWaiting').
 */
var MARK = '__om-shell';          // stored in every cache made this way; caches of v17 and older have none
var FILE_TYPE = { js: /javascript/, css: /text\/css/, html: /text\/html/ };

/** Downloads the whole set first and only then stores it. One missing or odd file = nothing is stored. */
function fillShell() {
  return Promise.all(SHELL.map(function (u) {
    // The query keeps the browser and the CDN from answering with last version's copy.
    return fetch(new Request(u + '?v=' + VERSION, { cache: 'reload' })).then(function (res) {
      var ext = u === './' ? 'html' : u.split('.').pop();
      var type = res.headers.get('Content-Type') || '';
      if (!res.ok || res.redirected || (FILE_TYPE[ext] && !FILE_TYPE[ext].test(type))) throw new Error('App file not available: ' + u);
      return res.blob().then(function (b) {      // read to the end: a download cut off halfway fails here
        return [u, new Response(b, { headers: { 'Content-Type': type } })];
      });
    });
  })).then(function (files) {
    return caches.open(VERSION).then(function (c) {
      return Promise.all(files.map(function (f) { return c.put(f[0], f[1]); }))
        .then(function () { return c.put(MARK, new Response(VERSION)); });
    });
  });
}

/** True when this phone still has a cache from before versions were kept whole. Those pages cannot ask for the update. */
function hasOldStyleCache() {
  return caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return /^om-cms-/.test(k) && k !== VERSION; }).map(function (k) {
      return caches.open(k).then(function (c) { return c.match(MARK); }).then(function (m) { return !m; });
    }));
  }).then(function (old) { return old.indexOf(true) !== -1; });
}

self.addEventListener('install', function (e) {
  e.waitUntil(fillShell().then(hasOldStyleCache).then(function (old) { if (old) return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return /^om-cms-/.test(k) && k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

var refill = null;
var shellUrls = SHELL.map(function (u) { return new URL(u, self.registration.scope).href; });

// App files come from this version's cache only. Everything else goes to the network untouched.
self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  var url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  var page = e.request.mode === 'navigate';
  var key = page ? new URL('./', self.registration.scope).href : url.origin + url.pathname;
  if (!page && shellUrls.indexOf(key) === -1) return;
  e.respondWith(caches.open(VERSION).then(function (c) { return c.match(key); }).catch(function () { return null; }).then(function (hit) {
    if (hit) return hit;
    // The phone cleared the cache: use the network now and store the whole set again.
    if (!refill) refill = fillShell().catch(function () {}).then(function () { refill = null; });
    e.waitUntil(refill);
    return fetch(e.request);
  }));
});

function syncAndTell() {
  return OM.sync.run(false).then(function (summary) {
    return self.clients.matchAll({ includeUncontrolled: true }).then(function (clients) {
      clients.forEach(function (c) { c.postMessage({ type: 'synced', summary: summary }); });
      if (summary.offline || summary.retry) throw new Error('Not everything is uploaded — browser will retry');
    });
  });
}

// Android/Chrome: finishes uploads even after the app is closed.
self.addEventListener('sync', function (e) { if (e.tag === 'om-outbox') e.waitUntil(syncAndTell()); });
self.addEventListener('periodicsync', function (e) { if (e.tag === 'om-outbox') e.waitUntil(syncAndTell()); });
self.addEventListener('message', function (e) {
  if (e.data === 'sync') e.waitUntil(syncAndTell().catch(function () {}));
  if (e.data === 'skipWaiting') e.waitUntil(self.skipWaiting());
});
