// غيّر الرقم ده بعد أي تحديث عشان يمسح الـ cache القديم ويحمّل الجديد
const CACHE_VERSION = 'linkup-v3';

const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_VERSION).then((c) => c.addAll(ASSETS))
  );
  // يبدأ يشتغل فورًا من غير ما يستنى الـ tab القديم يقفل
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  // يمسح أي cache قديم (نسخ قديمة من linkup-v*)
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);

  // API والسوكيت: دايمًا من الشبكة، مش من الـ cache
  if (url.pathname.startsWith('/socket.io/') || url.pathname.startsWith('/api/')) return;

  // باقي الملفات: نجرب الشبكة الأول عشان ناخد أحدث نسخة،
  // ولو مفيش نت نرجع للـ cache (عشان التطبيق يشتغل أوفلاين)
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        // لو النسخة الجديدة وصلت، نحدّث الـ cache بيها
        const clone = res.clone();
        caches.open(CACHE_VERSION).then((c) => c.put(e.request, clone));
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
