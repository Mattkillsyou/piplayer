// The player page's service worker (served at /play-sw.js by src/pages/play.js; scope /play). It
// keeps the page and its static files, so a looper that starts with no network still gets its
// page: public/play.js then plays what the computer has stored. Its scope also covers /playlists,
// so it answers for exactly the seven paths below and leaves every other request alone.
// Kept within what Chrome 102 runs.
'use strict';

var CACHE = 'looper-v1';
var PATHS = [
  '/play', '/static/play.css', '/static/play.js', '/static/sha256.js',
  '/static/fonts/Silkscreen-Regular.woff2', '/static/fonts/Silkscreen-Bold.woff2', '/static/fonts/SpaceGrotesk-Variable.woff2'
];

// All seven or none: addAll stores nothing when one of them fails.
function fill() {
  return caches.open(CACHE).then(function (cache) { return cache.addAll(PATHS); });
}

self.addEventListener('install', function (e) {
  e.waitUntil(fill().then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(Promise.all([
    self.clients.claim(),
    caches.keys().then(function (names) {
      return Promise.all(names.filter(function (name) { return name !== CACHE; }).map(function (name) { return caches.delete(name); }));
    })
  ]));
});

// The network first: a 200 whose body is in within 3 seconds is stored and returned. A failure
// (a body that breaks off too), another status or the 3 seconds passing gives the stored copy when
// there is one, else whatever the network says.
function answer(request, path) {
  var net = fetch(request).then(function (res) {
    return res.status === 200 ? res.clone().arrayBuffer().then(function () { return res; }) : res;
  });
  net.catch(function () {}); // a failure that comes after the stored copy went out is nobody's
  var patience = new Promise(function (done) { setTimeout(done, 3000); });
  return caches.open(CACHE).then(function (cache) {
    function stored() {
      return cache.match(path).then(function (hit) { return hit || net; });
    }
    return Promise.race([net, patience]).then(function (res) {
      if (!res || res.status !== 200) return stored();
      var back = function () { return res; };
      return cache.put(path, res.clone()).then(back, back); // a copy that cannot be stored is still an answer
    }, stored);
  });
}

self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || PATHS.indexOf(url.pathname) < 0) return;
  e.respondWith(answer(e.request, url.pathname));
});

// public/play.js sends this once per page life, after its first sync that answered: a looper whose
// network comes up after its page did is served the stored copy at every start (the 3 seconds
// pass), and install runs only when this file changes, so without it a deploy would never reach
// that looper. The page that is running keeps its code until its next load.
self.addEventListener('message', function (e) {
  if (e.data === 'refresh') e.waitUntil(fill().catch(function () {}));
});
