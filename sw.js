const CACHE_NAME = 'tabikaro-public-v10';

const ASSETS_TO_CACHE = [
    './',
    './index.html',
    './privacy.html',
    './manifest.json',
    './icon.svg',
    './icon-192.png',
    './icon-512.png',
    './firebase-config.js',
    './css/styles.css',
    './js/state.js',
    './js/backend.js',
    './js/app.js'
];

self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS_TO_CACHE).catch(() => {}))
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((names) =>
            Promise.all(names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n)))
        )
    );
    self.clients.claim();
});

self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;
    const url = event.request.url;

    // 🚫 不快取 Firebase、Google Auth/Drive API、即時匯率 API
    if (
        url.includes('firebasedatabase.app') ||
        url.includes('firebaseio.com') ||
        url.includes('googleapis.com') ||
        url.includes('gstatic.com') ||
        url.includes('accounts.google.com') ||
        url.includes('exchangerate-api.com') ||
        url.includes('lh3.googleusercontent.com')
    ) {
        return;
    }

    // 🌐 同源靜態檔案採 Network-First，離線自動回退快取
    if (url.startsWith(self.location.origin)) {
        event.respondWith(
            fetch(event.request)
                .then((response) => {
                    if (response && response.status === 200) {
                        const clone = response.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
                    }
                    return response;
                })
                .catch(() =>
                    caches.match(event.request).then(
                        (cached) =>
                            cached ||
                            new Response('【離線模式】請連上網路後重新整理', {
                                status: 503,
                                headers: { 'Content-Type': 'text/plain; charset=utf-8' }
                            })
                    )
                )
        );
    }
});
