/* 墨阅离线壳：App Shell 预缓存 + API 网络优先、离线回缓存。
 * 只拦截同源 GET；SSE / POST / 搜索等实时请求交给网络。
 * 壳缓存随版本号变、正文缓存固定名字：升级前端不会清掉已下载的离线章节。 */
const SHELL_CACHE = 'inkreader-shell-v92';
const DATA_CACHE = 'inkreader-data-v1';
const SHELL = [
  '/', '/index.html',
  '/app.js?v=92', '/style.css?v=92', '/pageflip.js?v=83', '/search-merge.js?v=79', '/intro-format.js?v=79', '/reader-snapshot.js?v=79', '/author-search.js?v=79',
  '/manifest.json', '/icon-180.png?v=3', '/favicon.png',
];
// 需要离线可读的只读 API：书架、书籍详情、目录、正文、本地封面
const DATA_RE = /^\/api\/(?:books|books\/\d+|books\/\d+\/chapters|chapters\/\d+|cover\/\d+)$/;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

// 旧版本把壳和正文放在同一个 inkreader-vN 缓存里。升级时先把其中的
// API / 离线清单搬进固定的数据缓存，再删旧缓存，用户已下载的章节不会白下。
async function migrateLegacyData() {
  const keys = await caches.keys();
  const olds = keys.filter(k => /^inkreader-v\d+$/.test(k));
  if (!olds.length) return;
  const data = await caches.open(DATA_CACHE);
  for (const name of olds) {
    const old = await caches.open(name);
    for (const req of await old.keys()) {
      const p = new URL(req.url).pathname;
      if (!/^\/api\//.test(p) && !p.startsWith('/__ink_offline/')) continue;
      const res = await old.match(req);
      if (res) await data.put(req, res);
    }
  }
}

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    await migrateLegacyData();
    const keys = await caches.keys();
    // 只清旧壳缓存与旧版混合缓存，正文缓存（inkreader-data-*）跨版本保留
    await Promise.all(keys
      .filter(k => k !== DATA_CACHE && (k.startsWith('inkreader-shell-') || k.startsWith('inkreader-v')))
      .map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

async function networkFirst(req) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch {
    const hit = await cache.match(req);
    if (hit) return hit;
    return new Response(JSON.stringify({ ok: false, error: '离线且无缓存' }), {
      status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch {
    return new Response('', { status: 504 });
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.headers.get('accept')?.includes('text/event-stream')) return;

  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok) {
          const cache = await caches.open(SHELL_CACHE);
          cache.put('/index.html', res.clone());
        }
        return res;
      } catch {
        const cache = await caches.open(SHELL_CACHE);
        return (await cache.match('/index.html')) || (await cache.match('/')) || Response.error();
      }
    })());
    return;
  }

  if (DATA_RE.test(url.pathname)) {
    e.respondWith(networkFirst(req));
    return;
  }
  // 其余接口（任务进度、可用性探测、缓存占用等）随时在变，只走网络。
  // 以前它们会落到下面的「缓存优先」分支，一次响应被存下来后永远读到旧值，
  // 表现为「任务早完成了，页面还显示保存中」。
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(fetch(req).catch(() => new Response(
      JSON.stringify({ ok: false, error: '离线且无可用的实时数据' }),
      { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' } })));
    return;
  }
  // 其他 GET（图标、字体、静态资源）走缓存优先；SSE 流已在上面排除
  e.respondWith(cacheFirst(req));
});
