// Offline support: keeps a copy of the app on the device. publish.sh stamps a new version each
// time, which makes the browser fetch the new files and drop the old copy.
const VERSION = '20261207.0626-cfb499b+';
const CACHE = `binabapp-${VERSION}`;
const FILES = [
  './',
  'index.html',
  'style.css',
  'app.js',
  'model.js',
  'synth.js',
  'manifest.webmanifest',
  'icon.svg',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('binabapp-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// The saved copy first (works offline); the network for anything not saved.
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(caches.match(event.request, { ignoreSearch: true }).then((hit) => hit || fetch(event.request)));
});
