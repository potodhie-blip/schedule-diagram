// オフライン対応：開いたファイルを保存しておき、電波が無いときはそれを使う（ネット優先）
// 通知：サーバー（push-reminders）から届いたら必ず表示する（iPhone は表示しないと通知の許可が取り消される）
const VERSION = 'sd-v128';
// スタンプ・記念日カードの絵は中身が変わらないので、版を上げても消さない別の入れ物に入れ、先にそちらを使う
// （版を上げるたびに全部を取り直すと、電波の悪いときに絵が「？」になっていた）
const MEDIA = 'sd-media-v1';
const isMedia = (u) => /\/(stamp-anim|anniv-cards)\/[^/]+\.(webp|png|jpg)$/.test(u.pathname);
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION && k !== MEDIA).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  // 動く背景の動画は iPhone が少しずつ（Range で）読むので、ここを通さずそのまま読ませる（電波が無いときは止まった絵になる）
  if (e.request.headers.has('range') || e.request.destination === 'video' || /\.mp4($|\?)/.test(e.request.url)) return;
  const u = new URL(e.request.url);
  if (isMedia(u)) {
    e.respondWith(caches.open(MEDIA).then((c) => c.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request).then((res) => {
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }))));
    return;
  }
  e.respondWith(
    fetch(e.request)
      .then((res) => { const copy = res.clone(); if (res.ok) caches.open(VERSION).then((c) => c.put(e.request, copy)); return res; })
      // 電波が無いとき：保存した物。画面（HTML）以外の絵などに index.html を返すと「？」になるので、画面のときだけ index.html
      .catch(() => caches.match(e.request).then((r) => r || (e.request.mode === 'navigate' ? caches.match('./index.html') : Response.error()))),
  );
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  const title = typeof d.title === 'string' && d.title ? d.title : 'ゆじゅ〜る';
  const url = new URL(typeof d.url === 'string' ? d.url : './', self.registration.scope).href;
  e.waitUntil(self.registration.showNotification(title, {
    body: typeof d.body === 'string' ? d.body : '',
    tag: typeof d.tag === 'string' ? d.tag : undefined,
    icon: './icon-192.png',
    badge: './icon-192.png',
    data: { url },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || self.registration.scope;
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (c.url.startsWith(self.registration.scope) && 'focus' in c) { await c.focus(); if ('navigate' in c) await c.navigate(url).catch(() => {}); return; }
    }
    await self.clients.openWindow(url);
  })());
});
