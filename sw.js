/* ==========================================================
   ตรวจก่อนปิด — Service Worker (100% Offline Support)
   เมื่อแก้ไขไฟล์โค้ดหลัก (index.html, style.css, app.js)
   ให้เปลี่ยนเลข CACHE_VERSION เช่น 'v1' -> 'v2' เพื่อให้เครื่องผู้ใช้ล้างแคชเก่า
   ========================================================== */

const CACHE_VERSION = 'v2';
const CACHE_PREFIX = 'checkpoint-app-';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './checkpoints.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Handle only same-origin GET requests; never touch user data / IndexedDB / blobs
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // 1) checkpoints.json -> Network-First (cache: 'no-store') with offline Cache fallback
  // เพื่อให้ไฟล์รายการจุดตรวจที่ผู้ใช้แก้ไขบนโฮสต์อัปเดตทันทีเมื่อออนไลน์
  // และยังเปิดใช้งานได้ 100% เมื่อออฟไลน์
  if (url.pathname.endsWith('/checkpoints.json') || url.pathname === '/checkpoints.json') {
    event.respondWith(networkFirstConfig(request));
    return;
  }

  // 2) HTML navigation -> Cache-First with fallback to cached ./index.html
  if (request.mode === 'navigate') {
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then((cached) => {
        if (cached) return cached;
        return fetch(request)
          .then((response) => {
            if (response && response.ok) {
              const copy = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
            }
            return response;
          })
          .catch(() => caches.match('./index.html'));
      })
    );
    return;
  }

  // 3) Static app shell assets -> Cache-First, fallback to Network and cache
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});

async function networkFirstConfig(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const fresh = await fetch(request, { cache: 'no-store' });
    if (fresh && fresh.ok) {
      await cache.put('./checkpoints.json', fresh.clone());
      return fresh;
    }
    const cached = await cache.match('./checkpoints.json');
    return cached || fresh;
  } catch (_) {
    const cached = await cache.match('./checkpoints.json');
    if (cached) return cached;
    return new Response(
      JSON.stringify({ error: 'offline_no_cached_config' }),
      { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    );
  }
}
