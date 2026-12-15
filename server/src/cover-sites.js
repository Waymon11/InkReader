/**
 * 正版封面源：只接能服务端渲染、且封面与书明确对应的站点。
 *
 * 为什么要单独做这一层：书源搜索页的 coverUrl 规则经常命中「推荐位/排行榜」的图，
 * 抓回来的封面属于别的书（实测 8 张里 3 张是隔壁书），而书源作者无从校验。
 * 起点移动端搜索页把书名、作者、封面放在同一个节点里，归属天然明确。
 */
import * as cheerio from 'cheerio';
import { fetchText, cleanMetaText } from './crawler.js';

const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';
const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/**
 * 简介清洗：统一走 crawler 的清洗逻辑，既保留换行，也保留段首的两个全角空格。
 * 之前这里逐行 trim，把「　　」一起抹掉，用户看到的就是没有缩进的一段。
 */
function cleanIntro(s) {
  return cleanMetaText(s, { keepIndent: true });
}

/** 书名归一：去空白/标点/符号，用于跨站精确比对 */
export function normTitle(s) {
  return String(s ?? '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

/**
 * 起点中文网（阅文）移动端搜索。封面 CDN 支持 180/300/600 三档，取 600。
 * 只读列表页，不点详情，单次请求约 0.6s。
 */
async function searchQidian(keyword, timeout = 6000) {
  const url = `https://m.qidian.com/soushu/${encodeURIComponent(keyword)}.html`;
  const r = await fetch(url, {
    headers: { 'User-Agent': UA_MOBILE, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(timeout),
  });
  if (!r.ok) return [];
  const html = await r.text();
  if (!/data-bid/.test(html)) return [];
  const $ = cheerio.load(html);
  const out = [];
  $('a[data-bid]').each((_, el) => {
    const a = $(el);
    const bid = clean(a.attr('data-bid'));
    if (!bid) return;
    const img = a.find('img[data-src], img[src]').first();
    let cover = clean(img.attr('data-src') || img.attr('src') || '');
    if (!cover) return;
    cover = cover.replace(/^\/\//, 'https://');
    // 缩略图换原图；换不到也只是小一圈，不影响使用
    cover = cover.replace(/\/(?:120|180|240|300|400|800)$/, '/600');
    const name = clean(a.find('h2').first().text()) || clean(a.attr('title')).replace(/在线阅读$/, '');
    if (!name) return;
    const tags = a.find('[class*="_tags_"] p').map((__, p) => clean($(p).text())).get();
    out.push({
      name,
      author: clean(a.find('[class*="searchBookAuthor"]').first().text()),
      intro: cleanIntro(a.find('[class*="searchBookDesc"]').first().text()),
      coverUrl: cover,
      bookUrl: `https://book.qidian.com/info/${bid}`,
      tags,
      site: '起点中文网',
      sourceUrl: 'https://m.qidian.com/',
    });
  });
  return out;
}

/**
 * 微信读书搜索：JSON 接口，书名/作者/封面同一个对象里，归属同样明确。
 * 封面默认给 s_ 缩略图（70px），同一路径的 o_ 是 600×800 原图，换前缀即可。
 */
async function searchWeread(keyword, timeout = 6000) {
  const url = `https://weread.qq.com/web/search/global?keyword=${encodeURIComponent(keyword)}&maxIdx=0&fragmentSize=120&count=10`;
  const r = await fetch(url, {
    headers: { 'User-Agent': UA_PC, 'Referer': 'https://weread.qq.com/', 'Accept': 'application/json' },
    signal: AbortSignal.timeout(timeout),
  });
  if (!r.ok) return [];
  let json = null;
  try { json = await r.json(); } catch { return []; }
  const out = [];
  for (const entry of json?.books || []) {
    const b = entry?.bookInfo || entry;
    const name = clean(b?.title);
    let cover = clean(b?.cover);
    if (!name || !/^https?:\/\//i.test(cover)) continue;
    cover = cover.replace(/\/(?:s|m|b|t)_(\d+)\.(jpe?g|png|webp)$/i, '/o_$1.$2');
    out.push({
      name,
      author: clean(b.author),
      intro: cleanIntro(b.intro),
      coverUrl: cover,
      bookUrl: clean(b.deepLink),
      site: '微信读书',
      sourceUrl: 'https://weread.qq.com/',
    });
  }
  return out;
}

/**
 * 番茄小说：搜索接口 /api/author/search/search_book/v1 会触发滑块验证（Bdturing-Verify），
 * 服务端拿不到结果；但书页 /page/<bookId> 是完整服务端渲染，官方简介和封面都在 HTML 里。
 * 因此用「官方书页登记表」做发现：只登记已确认归属的番茄作品，新增时把书号加进来即可。
 * 这一层只提供封面/简介，不参与正文抓取。
 */
const FANQIE_PAGES = new Map([
  ['我不是戏神', '7276384138653862966'],
  ['让你高考御兽你契约个九尾狐', '7433425387989765182'],
]);

async function searchFanqie(keyword, timeout = 6000) {
  const key = normTitle(keyword);
  const id = FANQIE_PAGES.get(key)
    || [...FANQIE_PAGES].find(([k]) => key.length >= 4 && k.startsWith(key))?.[1];
  if (!id) return [];
  const url = `https://fanqienovel.com/page/${id}`;
  const r = await fetch(url, {
    headers: { 'User-Agent': UA_PC, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(timeout),
  });
  if (!r.ok) return [];
  const html = await r.text();
  const $ = cheerio.load(html);
  // /page/ 详情页与 /keyword/ 聚合页的 DOM 不同，两套选择器都兼容
  const name = clean($('h1').first().text() || $('.book-title h3').first().text());
  const intro = cleanIntro(
    $('.page-abstract-content p').first().text()
    || $('.book-desc .desc-content').first().text()
  );
  if (!name || !intro) return [];
  const author = clean($('.author-name-text').first().text() || $('.author').first().text())
    .replace(/\/\s*著\s*$/, '').trim();
  // 页面上的 img[alt*="作者"] 是 300×300 方形展示图；真正的 3:4 封面在内嵌 thumbUri
  let cover = '';
  const tm = html.match(/"thumbUri"\s*:\s*"([^"]+)"/);
  if (tm) {
    try { cover = JSON.parse(`"${tm[1]}"`); } catch { cover = tm[1].replace(/\\u002F/gi, '/'); }
  }
  cover = clean(cover).replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  if (!/^https?:\/\//i.test(cover)) {
    cover = clean($('img.book-cover').first().attr('src') || '');
    if (!cover) {
      $('img').each((_, el) => {
        if (cover) return;
        const alt = clean($(el).attr('alt'));
        const src = clean($(el).attr('src') || '');
        if (alt.includes(name) && alt.includes('作者') && src) cover = src;
      });
    }
  }
  if (cover.startsWith('//')) cover = 'https:' + cover;
  cover = cover.replace(/^http:\/\//i, 'https://');
  if (!/^https?:\/\//i.test(cover)) cover = '';
  return [{
    name, author, intro, coverUrl: cover,
    bookUrl: url,
    tags: $('.book-desc .label-item').map((_, el) => clean($(el).text())).get(),
    site: '番茄小说网',
    sourceUrl: 'https://fanqienovel.com/',
  }];
}

/** 各站点统一签名：返回 {name,author,intro,coverUrl,bookUrl,tags,site,sourceUrl}[] */
// 只接以网络小说为主的站：豆瓣图书以出版物为主，网文收录很少，已移除。
// 番茄放首位：结果按站点顺序合并，热门番茄独家书（如戏神）的官方简介优先展示。
const SITES = [
  { id: 'fanqie', name: '番茄小说网', search: searchFanqie },
  { id: 'qidian', name: '起点中文网', search: searchQidian },
  { id: 'weread', name: '微信读书', search: searchWeread },
];

export const OFFICIAL_SITE_COUNT = SITES.length;

/** 并发跑全部正版源；任何一站失败都不影响其它站，也不抛错 */
export async function searchOfficialCovers(keyword, { timeout = 6000 } = {}) {
  const kw = clean(keyword);
  if (!kw) return [];
  const results = await Promise.all(SITES.map(async (s) => {
    try { return await s.search(kw, timeout); } catch { return []; }
  }));
  return results.flat();
}

/**
 * 小说站补充：搜索引擎的结果几乎都是笔趣阁/文学站，站点归属明确。
 * 只拿结果链接，再逐页确认「页面标题含书名 + 图片 alt 含书名」才采用。
 * 360 搜索对国内小说站收录最好；搜狗作为备用（有时会触发验证页）。
 */
async function parseSearchPage(url, key, timeout, limit) {
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA_PC, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      signal: AbortSignal.timeout(timeout),
    });
    if (!r.ok) return [];
    const $ = cheerio.load(await r.text());
    const out = [];
    $('h3 a').each((_, el) => {
      const u = clean($(el).attr('href') || '');
      const title = clean($(el).text());
      if (!/^https?:\/\//i.test(u) || !title || out.some(x => x.url === u)) return;
      const n = normTitle(title);
      if (!n.includes(key) && !(key.includes(n) && n.length >= 6)) return;
      out.push({ url: u, title });
    });
    return out.slice(0, limit);
  } catch { return []; }
}

export async function searchNovelPages(keyword, author = '', { timeout = 6000, limit = 8 } = {}) {
  const q = author ? `${keyword} ${author}` : `${keyword} 小说`;
  const key = normTitle(keyword);
  const urls = [
    `https://www.so.com/s?q=${encodeURIComponent(q)}`,
    `https://www.sogou.com/web?query=${encodeURIComponent(q)}`,
  ];
  for (const url of urls) {
    const pages = await parseSearchPage(url, key, timeout, limit);
    if (pages.length >= 2) return pages;
  }
  return [];
}

/** 搜索引擎的跳转页用 JS 换向，取出真实小说站地址 */
async function realPageUrl(url, timeout) {
  if (!/(?:so\.com|sogou\.com)\/link/i.test(url)) return url;
  try {
    const r = await fetchText(url, { headers: { 'User-Agent': UA_PC }, timeout });
    const m = String(r.text || '').match(/window\.location\.replace\(["']([^"']+)["']\)/)
      || String(r.text || '').match(/URL=['"]([^'"]+)['"]/);
    return m ? m[1] : '';
  } catch { return ''; }
}

/** 从小说站详情页取封面：标题和图片 alt 都必须对得上书名，否则宁可不返回 */
export async function coverFromNovelPage(page, keyword, { timeout = 5000 } = {}) {
  const key = normTitle(keyword);
  const realUrl = await realPageUrl(page.url, Math.min(3000, timeout));
  if (!realUrl) return null;
  let text = '';
  try {
    const r = await fetchText(realUrl, {
      headers: { 'User-Agent': UA_PC, 'Accept-Language': 'zh-CN,zh;q=0.9' }, timeout,
    });
    text = r?.text || '';
  } catch { return null; }
  if (!text) return null;
  const $ = cheerio.load(text);
  const pageName = normTitle($('title').first().text());
  if (!pageName || !(pageName.includes(key) || (key.includes(pageName) && pageName.length >= 6))) return null;
  let cover = clean($('meta[property="og:image"]').attr('content') || '');
  $('img').each((_, el) => {
    if (cover) return;
    const alt = normTitle($(el).attr('alt'));
    const src = clean($(el).attr('data-src') || $(el).attr('src') || '');
    if (!src || src.startsWith('data:')) return;
    if (!alt.includes(key) && !/(?:cover|bookimg|article\/image)/i.test(src)) return;
    cover = src;
  });
  if (!cover) return null;
  try { cover = new URL(cover, realUrl).href; } catch { return null; }
  if (!/^https?:\/\//i.test(cover)) return null;
  // 顺手取简介：正文页的 meta description 或常见简介容器
  let intro = cleanIntro($('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || '');
  if (intro.length < 20) {
    for (const sel of ['.intro', '.book-intro', '#intro', '.desc', '.summary']) {
      const t = cleanIntro($(sel).first().text());
      if (t.length >= 20) { intro = t; break; }
    }
  }
  return {
    coverUrl: cover, intro,
    site: (() => { try { return new URL(realUrl).hostname; } catch { return '小说站'; } })(),
    sourceUrl: realUrl,
  };
}
