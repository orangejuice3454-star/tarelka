/* Service worker «Тарелки»: хранит файлы приложения в телефоне, чтобы оно открывалось без интернета.
   ВАЖНО: при каждой выкладке повышать VERSION, иначе телефон покажет старую версию. */
const VERSION = 'v11';
const CACHE = 'tarelka-' + VERSION;
const FILES = [
  './', './index.html', './style.css', './app.js', './spravochnik.js',
  './manifest.webmanifest', './vendor/barcode-detector.js', './vendor/zxing_reader.wasm', './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png', './icons/icon.svg',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('tarelka-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* Файлы приложения — из памяти телефона; всё чужое (база штрихкодов) — напрямую из интернета. */
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then(hit => hit ||
      fetch(req).catch(() => req.mode === 'navigate' ? caches.match('./index.html') : Response.error()))
  );
});
