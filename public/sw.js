/**
 * ホーム画面から開くアプリ（PWA）用のサービスワーカー。
 * 画面（HTML・アイコン）だけを覚えておき、電波が弱いときでも画面は開けるようにする。
 *   - 画面は「まずネット、だめなら覚えたもの」（直したものがすぐ届くように）。
 *     ただしネットが1.5秒で返らないときは覚えたものを先に出す（開くのを待たせない。届いたものは次回用に覚える）
 *   - /api/ と、ほかのサイト（pdf.js・LINE・Google マップ）は覚えない・さわらない
 * 中身を変えたら CACHE の番号を上げる（古い覚えを消す）。
 */
const CACHE = 'enishi-v38';
const WAIT_MS = 1500;
const SHELL = ['/', '/manual', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  const fresh = fetch(request).then((response) => {
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE).then((cache) => cache.put(request, copy));
    }
    return response;
  });
  const saved = () => caches.match(request, { ignoreSearch: true }).then((hit) => hit || caches.match('/'));
  event.waitUntil(fresh.catch(() => {}));
  event.respondWith(new Promise((resolve) => {
    let done = false;
    const give = (response) => { if (!done && response) { done = true; resolve(response); } };
    // 遅いときは覚えたものを先に（覚えが無ければネットを待つ）
    const timer = setTimeout(() => saved().then(give), WAIT_MS);
    fresh.then((response) => { clearTimeout(timer); give(response); })
      .catch(() => { clearTimeout(timer); saved().then((hit) => give(hit || Response.error())); });
  }));
});
