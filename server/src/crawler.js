import iconv from 'iconv-lite';
import * as cheerio from 'cheerio';
import { config } from './config.js';
import { makeCtx, evalRule, evalList, evalField, absoluteUrl, debugRule } from './rule-engine.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/**
 * 元数据清洗：书源规则常把 <br>、&nbsp; 或未解码的 \n 当简介原文返回。
 * keepIndent=true 时保留段首中文缩进（最多两个全角空格），否则书名/作者等字段
 * 仍按老逻辑去掉首尾空白。简介必须走前者，否则「　　」会被整段抹平。
 */
export function cleanMetaText(raw, { keepIndent = false } = {}) {
  let s = String(raw ?? '');
  if (!s) return '';
  s = s.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
  s = s.replace(/<br\s*\/?>/gi, '\n').replace(/\\+n/gi, '\n');
  if (/<[a-z][\s\S]*>/i.test(s)) {
    const $ = cheerio.load(`<div id="__ink_meta">${s}</div>`);
    $('#__ink_meta br').replaceWith('\n');
    s = $('#__ink_meta').text();
  }
  for (let i = 0; i < 2; i++) {
    s = s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  }
  s = s.split('\n').map(line => {
    const lead = line.match(/^[ \t\u3000]*/)[0];
    const body = line.slice(lead.length).replace(/[ \t\u3000]+/g, ' ').trimEnd();
    if (!body) return '';
    if (!keepIndent) return body;
    const full = (lead.match(/\u3000/g) || []).length;
    const half = (lead.match(/[ \t]/g) || []).length;
    return '\u3000'.repeat(Math.min(2, full + Math.floor(half / 2))) + body;
  }).join('\n');
  return s
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '')
    .replace(/^(["'])([\s\S]*)\1$/, '$2');
}

const INTRO_JUNK = /uaredirect|search_top|bqg_panel|设为首页|加入收藏|联系我们|搜索结果|too many requests|请求过于频繁|访问频繁|验证码|<js>|function\s*\(|window\.|document\.|var\s+\w+\s*=|\\u[0-9a-f]{4}|新书已发布|请收藏|最新网址|手机阅读|全文阅读|QQ群|微信群|本站域名/i;

// 书源多数没有单独的「完本状态」规则，但 kind 里常带 og:novel:status，简介/最新章节也常写完结/连载。
const DONE_STATUS = /(已?完结|完本|全本|已完本|大结局|完本感言|全书完|终章)/i;
const SERIAL_STATUS = /(连载中|连载|未完待续|更新中|持续更新|未完)/i;

export function normalizeBookStatus(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (/追更|连载|未完|更新中/i.test(s)) return '追更';
  if (/完本|完结|全本|已完/i.test(s)) return '完本';
  return '';
}

export function inferBookStatus(...parts) {
  const text = parts.filter(Boolean).join(' ');
  if (!text.trim()) return '';
  if (DONE_STATUS.test(text)) return '完本';
  if (SERIAL_STATUS.test(text)) return '追更';
  return '';
}

/** 详情页大多带 og:novel:status 元信息，比书源规则可靠；没有则看「状态：连载中」这类文案 */
export function detectStatusFromPage(html) {
  const s = String(html || '');
  if (!s) return '';
  for (const tag of s.match(/<meta\b[^>]*>/gi) || []) {
    if (!/og:novel:status|og:book:status|book:status/i.test(tag)) continue;
    const content = tag.match(/content\s*=\s*["']([^"']*)["']/i);
    const v = normalizeBookStatus(content?.[1]);
    if (v) return v;
  }
  const plain = s
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  // 页面里可能有多处「状态」，取第一条能识别出连载/完结的
  const re = /(?:作品状态|书籍状态|本书状态|小说状态|连载状态|状\s*态)\s*[:：]?\s*([^\s|,，。;；<>]{1,10})/g;
  let m;
  while ((m = re.exec(plain))) {
    const v = normalizeBookStatus(m[1]);
    if (v) return v;
  }
  return '';
}

/** 书源规则抓错字段时，简介常变成整页导航或 JS；这类内容不许写进书库 */
export function isValidIntro(text) {
  const s = cleanMetaText(text);
  if (s.length < 12 || s.length > 3000) return false;
  if (INTRO_JUNK.test(s)) return false;
  if (/^[{\[]/.test(s) || /\b(json|api|error|undefined|null)\b/i.test(s.slice(0, 80))) return false;
  const lines = s.split(/\n+/).filter(Boolean);
  if (lines.length > 14) return false;
  const chinese = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  if (chinese < 8 || chinese / s.length < 0.45) return false;
  return true;
}

/** 只识别明确的垃圾简介（整页导航/脚本/限流页）；正常多段文字（含对白/列举，换行可很多）不动 */
export function isGarbageIntro(text) {
  const s = cleanMetaText(text);
  if (!s) return false;
  // 注意：不能按换行行数判定——正常简介里“烛龙…/相柳…”这类逐条列举或对白会自然产生大量短行，
  // 曾因此把用户的正常简介误判乱码清空。只保留脚本/导航词/JSON 这类确定性特征。
  return INTRO_JUNK.test(s) || /^[{\[]/.test(s);
}

/** 封面常被防盗链拦截：依次尝试图片站、书源站和无 Referer，命中即缓存复用 */
const coverCache = new Map();
// 少数图床只认自家 Referer（豆瓣不带直接 418），提前给出正确来源，省掉一次必然失败的请求
const REFERER_RULES = [
  [/(^|\.)doubanio\.com$/i, 'https://book.douban.com/'],
];
function refererFor(url) {
  try {
    const host = new URL(url).hostname;
    for (const [re, ref] of REFERER_RULES) if (re.test(host)) return ref;
  } catch {}
  return '';
}
export async function fetchCover(url, sourceUrl = '', { timeout = 4500, maxTries = 99 } = {}) {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return null;
  const hit = coverCache.get(u);
  if (hit && Date.now() - hit.at < 24 * 3600 * 1000) return hit.data;
  const refs = [];
  const forced = refererFor(u);
  if (forced) refs.push(forced);
  try { refs.push(new URL(u).origin + '/'); } catch {}
  if (/^https?:\/\//i.test(String(sourceUrl || ''))) {
    try { refs.push(new URL(sourceUrl).origin + '/'); } catch {}
  }
  let data = null;
  for (const ref of [...new Set(refs), ''].slice(0, Math.max(1, maxTries))) {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': ref }, signal: AbortSignal.timeout(timeout) });
      const ct = r.headers.get('content-type') || '';
      if (!r.ok || !ct.startsWith('image/')) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 1500 || buf.length > 5 * 1024 * 1024) continue;
      data = { buf, ct };
      break;
    } catch {}
  }
  if (data) coverCache.set(u, { at: Date.now(), data });
  return data;
}

/** 搜索结果清洗：过滤限流页/未展开规则，并统一来源标识，避免试读与加书失联 */
export function cleanSearchBook(book, source) {
  const name = cleanMetaText(book.name).slice(0, 80);
  const author = cleanMetaText(book.author).slice(0, 40);
  if (!name || INTRO_JUNK.test(name) || name.length < 2) return null;
  if (/^(undefined|null|true|false|y)$/i.test(name)) return null;
  const bookUrl = String(book.bookUrl || '').trim();
  if (!/^https?:\/\//i.test(bookUrl) || /[${}\n]/.test(bookUrl)) return null;
  let coverUrl = String(book.coverUrl || '').trim();
  if (!/^https?:\/\//i.test(coverUrl) || coverUrl === bookUrl
    || /\/search\/|\/api\/|too%20many|too many|验证码/i.test(coverUrl)) coverUrl = '';
  let intro = cleanMetaText(book.intro, { keepIndent: true });
  if (!isValidIntro(intro)) intro = '';
  let latestChapter = cleanMetaText(book.latestChapter).replace(/\s+/g, ' ').slice(0, 60);
  if (/^[{\[]|uaredirect|search_top|too many/i.test(latestChapter)) latestChapter = '';
  return {
    name, author,
    kind: cleanMetaText(book.kind).slice(0, 20),
    intro, coverUrl, bookUrl,
    origin: source.url,
    originName: source.name,
    sourceId: source.id,
    wordCount: String(book.wordCount || '').slice(0, 40),
    latestChapter,
    bookStatus: normalizeBookStatus(book.bookStatus) || inferBookStatus(book.bookStatus, book.kind, latestChapter, intro),
  };
}

/** 正文清洗：书源 @html 规则返回的是 HTML 源码，转成干净纯文本（保留段落换行） */
function cleanContent(raw) {
  let s = String(raw ?? '');
  if (!s || !/<[a-z][\s\S]*>/i.test(s)) return s;
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  const $ = cheerio.load(`<div id="__ink_body">${s}</div>`);
  const body = $('#__ink_body');
  body.find('br').replaceWith('\n');
  body.find('p,div,h1,h2,h3,h4,h5,h6,li').each((_, el) => $(el).append('\n'));
  s = body.text()
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s;
}

/**
 * 编码探测（借鉴 Z-Reader 三层法，本地化改造）：
 * ①书源 rule.charset ②HTTP header charset ③HTML <meta charset> ④UTF-8 解码是否有 U+FFFD 兜底 GB18030。
 * 只在未显式指定 charset 时才探测，避免覆盖书源作者写死的编码。
 * normalize：gbk/gb2312 统一到 gb18030（后者是前者的超集，兼容性更好）。
 */
function normalizeCharset(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/["']/g, '');
  if (s === 'gbk' || s === 'gb2312') return 'gb18030';
  return s;
}
function detectCharset(buf, headers, forced) {
  const fc = normalizeCharset(forced);
  if (fc) return fc;
  const ct = headers.get('content-type') || '';
  const hm = ct.match(/charset\s*=\s*([\w-]+)/i);
  if (hm) return normalizeCharset(hm[1]) || 'utf-8';
  // 只看 head 前 4KB，避免整页 utf8 解码浪费；meta 标签本身是 ASCII，用 latin1 读即可
  const head = buf.subarray(0, 4096).toString('latin1');
  const mm = head.match(/<meta\b[^>]*charset\s*=\s*["']?\s*([\w-]+)/i)
    || head.match(/charset\s*=\s*["']?\s*([\w-]+)/i);
  if (mm) return normalizeCharset(mm[1]) || 'utf-8';
  // UTF-8 解码出现替换符说明大概率是 GBK 系，兜底到 gb18030
  return buf.toString('utf8').includes('\uFFFD') ? 'gb18030' : 'utf-8';
}

/** 是否值得重试：网络错误 / 5xx / 408 / 429 可重试；4xx（除 408/429）不重试（重试无意义）；超时不重试（避免加倍拖慢搜索） */
function shouldRetryError(e, status) {
  if (status != null) return status === 408 || status === 429 || status >= 500;
  // AbortError = 超时，交由调用方的 timeout 控制，不重试
  if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) return false;
  return true; // fetch 抛出的网络层错误（ECONNRESET 等）
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

export { normalizeCharset, detectCharset, shouldRetryError };

export async function fetchText(url, { charset = '', headers = {}, timeout = config.fetchTimeout, method = 'GET', body = null, retries = 1 } = {}) {
  if (!url) throw new Error('URL 为空');
  let target = String(url);
  let reqHeaders = { ...headers }, reqMethod = method, reqBody = body, reqCharset = charset;
  // Legado 请求写法：URL,{ "method":"POST", "body":"...", "headers":{...} }
  const inline = target.match(/^(https?:\/\/[^\s,]+),\s*(\{[\s\S]*\})$/);
  if (inline) {
    target = inline[1];
    try {
      const opt = JSON.parse(inline[2]);
      if (opt.method) reqMethod = opt.method;
      if (opt.body !== undefined) reqBody = opt.body;
      if (opt.headers) reqHeaders = { ...reqHeaders, ...opt.headers };
      if (opt.charset) reqCharset = opt.charset;
    } catch {}
  }
  // Legado 规则里的 body 常写成 JSON 对象，fetch 只接受字符串，必须序列化
  if (reqBody && typeof reqBody === 'object' && !(reqBody instanceof ArrayBuffer) && !Buffer.isBuffer(reqBody)) {
    reqBody = JSON.stringify(reqBody);
    if (!Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-type')) {
      reqHeaders['Content-Type'] = 'application/json;charset=UTF-8';
    }
  }
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const resp = await fetch(target, {
        method: reqMethod,
        headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9', ...reqHeaders },
        body: reqBody,
        redirect: 'follow',
        signal: controller.signal,
      });
      const buf = Buffer.from(await resp.arrayBuffer());
      const cs = detectCharset(buf, resp.headers, reqCharset);
      let text;
      try { text = iconv.decode(buf, cs || 'utf-8'); }
      catch { text = buf.toString('utf8'); }
      const result = { text, url: resp.url || target, status: resp.status, headers: resp.headers };
      // HTTP 错误状态也可触发重试（重试条件基于 status，失败前不解析正文）
      if (!resp.ok && shouldRetryError(null, resp.status) && attempt < retries) {
        lastErr = new Error('HTTP ' + resp.status);
        await sleep(300 * (attempt + 1));
        continue;
      }
      return result;
    } catch (e) {
      lastErr = e;
      if (attempt >= retries || !shouldRetryError(e, null)) throw e;
      await sleep(300 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('抓取失败');
}

function parseSource(raw) {
  if (typeof raw === 'string') { try { return JSON.parse(raw); } catch { return {}; } }
  return raw || {};
}

// Legado 书源的 header 字段是站点要求的请求头（QQ 系尤其依赖 Referer），
// 旧 reader 会整体带入，墨阅此前只用默认 UA，导致搜索有结果但目录/正文失败。
function sourceHeaders(source) {
  try {
    const raw = parseSource(source.raw).header;
    const h = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!h || typeof h !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(h)) {
      if (v === null || v === undefined) continue;
      const key = String(k).toLowerCase();
      const canonical = { 'user-agent': 'User-Agent', 'referer': 'Referer', 'content-type': 'Content-Type', 'cookie': 'Cookie', 'accept': 'Accept', 'origin': 'Origin' }[key] || k;
      out[canonical] = String(v);
    }
    return out;
  } catch { return {}; }
}

/** 搜索单源 */
export async function searchInSource(source, keyword, timeout = 8000) {
  const s = parseSource(source.raw);
  let searchRaw = String(s.searchUrl || '').split('@js:')[0].trim();
  // 有些书源把 searchUrl 整个写成 <js> 表达式，先求值得到真实地址
  if (/^<js>[\s\S]*<\/js>$/i.test(searchRaw)) {
    try { searchRaw = String(debugRule(searchRaw, '', s.bookSourceUrl || source.url, keyword).steps?.[0]?.value || ''); } catch {}
  }
  searchRaw = searchRaw.replace(/\{\{key\}\}/g, encodeURIComponent(keyword))
    .replace(/\{\{page\}\}/g, '1');
  // Legado 的 searchUrl 常写成「地址,{请求选项}」：先拆选项再补域名，
  // 否则 "/pserchs.php,{...}" 这种相对地址会整串当成 URL 解析失败（源看着是死的）。
  const baseHint = String(s.bookSourceUrl || source.url || '').split('#')[0];
  let urlPart = searchRaw, optPart = '';
  const optMatch = searchRaw.match(/^([\s\S]*?)\s*,\s*(\{[\s\S]*\})$/);
  if (optMatch) { urlPart = optMatch[1].trim(); optPart = optMatch[2]; }
  // 地址里还可能带 {{java.xxx}} 模板；不先求值就补不出域名
  if (/\{\{/.test(urlPart)) {
    try {
      const ctx0 = makeCtx('', baseHint, keyword, null, s.jsLib);
      const v = evalRule(urlPart, ctx0);
      if (v) urlPart = String(v).trim();
    } catch {}
  }
  if (urlPart && !/^https?:\/\//i.test(urlPart)) urlPart = absoluteUrl(urlPart, baseHint);
  const searchUrl = optPart ? `${urlPart},${optPart}` : urlPart;
  if (!searchUrl) return { source, books: [], error: '书源未配置 searchUrl' };
  try {
    const { text, url } = await fetchText(searchUrl, { charset: s.charset || '', headers: sourceHeaders(source), timeout });
    let json = null;
    try { json = JSON.parse(text); } catch {}
    const ctx = makeCtx(text, url, keyword, json, s.jsLib);
    ctx.result = text; // Legado 的 <js> 规则默认从 result 读取页面原文
    const ruleSearch = s.ruleSearch || {};
    const list = evalList(ruleSearch.bookList, ctx);
    const books = [];
    const seen = new Set();
    // 先解析基础字段构成 book 对象，用于 {{book.xxx}} 插值（Legado 常见：用列表字段拼详情 URL）
    const baseFields = ['name', 'author', 'kind', 'intro', 'wordCount', 'lastChapter', 'coverUrl', 'status'];
    for (const item of list) {
      const rawBook = {};
      for (const f of baseFields) {
        const v = evalField(ruleSearch[f], item, ctx);
        const val = Array.isArray(v) ? v[0] : v;
        rawBook[f] = f === 'intro' ? cleanMetaText(val, { keepIndent: true })
          : (f === 'name' || f === 'author' ? cleanMetaText(val) : String(val ?? '').trim());
      }
      // 把 {{book.xxx}} 替换为当前列表项已解析出的字段值，再交给规则引擎求值
      const interpolate = (rule) => {
        if (!rule) return '';
        return String(rule).replace(/\{\{\s*book\.([\w]+)\s*\}\}/g, (m, key) => {
          const v = rawBook[key] ?? rawBook[({ lastChapter: 'lastChapter', wordCount: 'wordCount' })[key]] ?? '';
          return String(v ?? '');
        });
      };
      const name = String(rawBook.name || '').trim();
      if (!name) continue;
      // 部分书源 bookUrl 规则引用 {{book.kind}} 等；也兼容书名插值
      const bookUrlRule = interpolate(ruleSearch.bookUrl);
      const coverUrlRule = interpolate(ruleSearch.coverUrl);
      const bookUrl = absoluteUrl(evalField(bookUrlRule, item, ctx), url);
      // 规则未展开的模板/JSON body 不是可访问链接，直接过滤，避免加书和试读失败
      if (!/^https?:\/\//i.test(bookUrl) || /[${}\n]/.test(bookUrl)) continue;
      const clean = cleanSearchBook({
        name,
        // 有的书源把「作者：张三」整段当作者名，带出来会让读者以为不是同一本书
        author: String(rawBook.author ?? '').replace(/^\s*作\s*者\s*[:：]\s*/, '').trim(),
        kind: rawBook.kind,
        intro: rawBook.intro,
        coverUrl: absoluteUrl(evalField(coverUrlRule, item, ctx), url),
        bookUrl,
        wordCount: rawBook.wordCount,
        latestChapter: rawBook.lastChapter,
        bookStatus: rawBook.status,
      }, source);
      if (!clean) continue;
      const key = clean.name + '|' + clean.bookUrl;
      if (seen.has(key)) continue;
      seen.add(key);
      books.push(clean);
    }
    return { source, books };
  } catch (e) {
    return { source, books: [], error: e.message };
  }
}

/** 只抓书籍详情页取封面（不拉目录）：搜书结果按需补封面专用。
 *  不拉目录是刻意的——fetchBookDetail 会顺带抓整本目录，遇到慢源能拖几十秒。 */
export async function fetchBookCover(source, bookUrl, timeout = 4000) {
  const s = parseSource(source.raw);
  try {
    const { text, url } = await fetchText(bookUrl, {
      charset: s.charset || '', headers: sourceHeaders(source), timeout, retries: 0,
    });
    let json = null;
    try { json = JSON.parse(text); } catch {}
    const ctx = makeCtx(text, url, '', json, s.jsLib);
    ctx.result = text;
    const ri = s.ruleBookInfo || {};
    if (ri.init) {
      try {
        const scoped = evalRule(ri.init, ctx);
        const obj = Array.isArray(scoped) ? scoped[0] : scoped;
        if (obj && typeof obj === 'object') ctx.json = obj;
      } catch {}
    }
    return absoluteUrl(evalField(ri.coverUrl, null, ctx), url);
  } catch { return ''; }
}

/** 书籍详情 + 目录 */
export async function fetchBookDetail(source, bookUrl, tocUrl = '', timeout = 0) {
  const s = parseSource(source.raw);
  try {
    const { text, url } = await fetchText(bookUrl, { charset: s.charset || '', headers: sourceHeaders(source), timeout: timeout || config.fetchTimeout });
    let json = null;
    try { json = JSON.parse(text); } catch {}
    const ctx = makeCtx(text, url, '', json, s.jsLib);
    ctx.result = text; // <js> 规则默认从 result 读取页面原文
    const ri = s.ruleBookInfo || {};
    // Legado 的 init 把后续字段限制到 JSON 的某个子树（如 $.data.bookInfo）
    if (ri.init) {
      try {
        const scoped = evalRule(ri.init, ctx);
        const obj = Array.isArray(scoped) ? scoped[0] : scoped;
        if (obj && typeof obj === 'object') ctx.json = obj;
      } catch {}
    }
    const get = (rule) => absoluteUrl(evalField(rule, null, ctx), url);
    const detailKind = cleanMetaText(evalField(ri.kind, null, ctx));
    const detailIntro = cleanMetaText(evalField(ri.intro, null, ctx), { keepIndent: true });
    const detailLatest = String(evalField(ri.latestChapter, null, ctx) || '').trim();
    const explicitStatus = normalizeBookStatus(evalField(ri.status ?? ri.bookStatus, null, ctx));
    // 最新章节出现「完本感言/大结局」这类字眼比站点状态更可信，优先按完本处理
    const chapterDone = /(完本感言|全书完|大结局|已完结|完本)/.test(detailLatest);
    const detail = {
      name: cleanMetaText(evalField(ri.name, null, ctx)).replace(/^书\s*名\s*[:：]\s*/, ''),
      author: cleanMetaText(evalField(ri.author, null, ctx)).replace(/^作\s*者\s*[:：]\s*/, ''),
      kind: detailKind,
      intro: detailIntro,
      coverUrl: get(ri.coverUrl),
      wordCount: String(evalField(ri.wordCount, null, ctx) || '').trim(),
      latestChapter: detailLatest,
      bookStatus: chapterDone ? '完本'
        : (explicitStatus || detectStatusFromPage(text) || inferBookStatus(detailKind, detailLatest, detailIntro)),
    };
    // 目录页
    const chapterUrl = absoluteUrl(tocUrl || get(ri.tocUrl), url);
    const chapters = await fetchChapters(source, chapterUrl || bookUrl, timeout || config.fetchTimeout);
    return { detail, chapters };
  } catch (e) {
    return { detail: {}, chapters: [], error: e.message };
  }
}

export async function fetchChapters(source, tocUrl, timeout = 0) {
  const s = parseSource(source.raw);
  const rt = s.ruleToc || {};
  // Legado 的分页目录：ruleBookInfo.nextTocUrl 指向「下一页目录」的链接。
  // 不跟进的话，分页源只会拿到第一页（常见 50/100 章），书看着有目录其实缺后面几千章。
  const nextRule = s.ruleBookInfo?.nextTocUrl || rt.nextTocUrl || '';
  const T = timeout || config.fetchTimeout;
  const chapters = [];
  const seenUrl = new Set();
  const seenPage = new Set();
  const queue = tocUrl ? [tocUrl] : [];
  let page = 0;
  while (queue.length && page < 80) {
    const url = queue.shift();
    if (!url || seenPage.has(url)) continue;
    seenPage.add(url);
    page++;
    try {
      const { text, url: realUrl } = await fetchText(url, { charset: s.charset || '', headers: sourceHeaders(source), timeout: T });
      let json = null;
      try { json = JSON.parse(text); } catch {}
      const ctx = makeCtx(text, realUrl, '', json, s.jsLib);
      ctx.result = text; // <js> 规则默认从 result 读取页面原文
      const list = evalList(rt.chapterList, ctx);
      for (const item of list) {
        const title = String(evalField(rt.chapterName, item, ctx) || '').trim();
        if (!title) continue;
        const chapterUrl = absoluteUrl(evalField(rt.chapterUrl, item, ctx), realUrl);
        if (chapterUrl && seenUrl.has(chapterUrl)) continue;
        if (chapterUrl) seenUrl.add(chapterUrl);
        chapters.push({ title, url: chapterUrl });
      }
      if (!nextRule) break;
      // 下一页规则可能只给一条地址，也可能一次给整本所有分页（下拉框 option 列表）
      let nv = null;
      try { nv = evalRule(nextRule, ctx); } catch { nv = null; }
      const cands = (Array.isArray(nv) ? nv : [nv])
        .map(x => absoluteUrl(typeof x === 'string' ? x : (x?.url || x?.href || x?.value || ''), realUrl))
        .filter(Boolean);
      for (const u of cands) if (!seenPage.has(u)) queue.push(u);
    } catch {
      continue;
    }
  }
  return chapters;
}

/** 正文抓取 */
export async function fetchChapterContent(source, chapterUrl, timeout = 0) {
  const s = parseSource(source.raw);
  const rc = s.ruleContent || {};
  // 有些站把一章拆成多页（{cid}_2.html 这种），Legado 用 nextContentUrl 续读；
  // 不支持的话每章只拿到第一页，看着有正文其实被截断。
  const nextRule = rc.nextContentUrl || '';
  const T = timeout || config.fetchTimeout;
  const seen = new Set();
  let url = chapterUrl;
  let out = '';
  while (url && seen.size < 20 && !seen.has(url)) {
    seen.add(url);
    let text, realUrl;
    try {
      ({ text, url: realUrl } = await fetchText(url, { charset: s.charset || '', headers: sourceHeaders(source), timeout: T }));
    } catch {
      break;
    }
    let json = null;
    try { json = JSON.parse(text); } catch {}
    const ctx = makeCtx(text, realUrl, '', json, s.jsLib);
    ctx.result = text; // <js> 规则默认从 result 读取页面原文
    let content = evalRule(rc.content, ctx, true);
    if (Array.isArray(content)) content = content.join('\n');
    const part = cleanContent(content);
    if (part) out += (out ? '\n' : '') + part;
    if (!nextRule) break;
    let nv = null;
    try { nv = evalRule(nextRule, ctx); } catch { nv = null; }
    const cands = (Array.isArray(nv) ? nv : [nv])
      .map(x => absoluteUrl(typeof x === 'string' ? x : (x?.url || x?.href || ''), realUrl))
      .filter(Boolean);
    url = cands.find(u => !seen.has(u)) || '';
  }
  return stripSiteChrome(out);
}

/**
 * 有些书源（如玄幻阁吧）把整页的 script、推荐书单、免责声明一起塞进正文容器，
 * 读者会在正文里看到 `var preview_page = ...` 和一堆推荐书名。这里只从「首尾」切掉
 * 站点外壳：头部逐行丢弃不含中文的脚本/样式行，尾部从第一条站点声明行起整段丢弃。
 * 中间正文一律不动，避免误删对白里的短句。
 */
const CHROME_HEAD = /^(?:var\s+[A-Za-z_$][\w$]*\s*=|let\s+[A-Za-z_$][\w$]*\s*=|const\s+[A-Za-z_$][\w$]*\s*=|function\s+[A-Za-z_$][\w$]*\s*\(|if\s*\(|for\s*\(|while\s*\(|document\.|window\.|return\b|show_tj\b|style_ban\d*\(|read\d*\(|bottoma\(|<\/?script|<!--)/;
// 页面标题行常是「书名_卷名 第N章 章名_站名」，字符多但不是正文
const PAGE_TITLE = /_.*_(?:.+网|.+阅读|.+书城|.+文学)/;
const CHROME_TAIL = /^(?:随机推荐|简介[:：]|本?类?相关?推荐|推荐阅读|推荐书单|猜你喜欢|本站推荐|热门推荐|重要声明|免责声明|版权声明|地图导航|Copyright|版权所有|请返回|返回首页|阅读更多|最新网址|手机用户|手机同步阅读|本站所有|本站域名|高速文字首发|上一章|下一章|章节目录|投推荐票|加入书签|全文字更新|牢记网址|目录\s*$)/i;
const CHROME_TAIL_HINT = /^[《「].{1,40}[》」]$/; // 推荐书单那一堆纯书名行
// 阅读页顶部的面包屑/工具栏（书架、字号、字体、投票按钮）
const HEAD_UI = /^(?:您的位置[:：]?|当前位置[:：]?|首页|将本站|设为首页|收藏本站|随机推荐|推荐[:：]|本类推荐|相关推荐|猜你喜欢|热门推荐|最新推荐|本站推荐|加入书架|标记书签|投推荐票|推荐票|报错|求片|返回目录|默认|护眼|夜间|日间|字号|字体|背景|作者[:：]|更新时间|本章字数|字数[:：]|soso\b|read\d*\(|style_ban|bottoma|show_tj)/;
const HEAD_TOOLBAR = /[|｜]/; // 「加入书架 | 标记书签 |」这类按钮条
const SCRIPT_LINE = /^[A-Za-z_$][\w$.]*\s*\([^()]*\)\s*;?$/;
export function stripSiteChrome(text) {
  // 首尾各切一轮后尾部阈值会变（35% 位置前移），再跑一轮才能收敛，最多 3 轮
  let cur = String(text || '');
  for (let pass = 0; pass < 3; pass++) {
    const next = stripOnce(cur);
    if (next === cur) break;
    cur = next;
  }
  return strongTailSweep(cur);
}

// 顶部/底部残留按「35% 之后才扫」会漏掉短章节，这里只对绝不会出现在正文开头的
// 强特征行（推荐栏/声明/导航条）从头扫一遍
const STRONG_TAIL = /^(?:随机推荐[:：]|本类推荐|相关推荐|推荐阅读|推荐书单|重要声明|免责声明|版权声明|地图导航|Copyright|版权所有|牢记网址|全文字更新|投推荐票|加入书签)/i;
function strongTailSweep(text) {
  const lines = String(text || '').split('\n');
  // 从末尾往前找最后一个特征行：推荐栏在正文开头也可能出现（有的站把推荐放章节顶部），
  // 只有落在后 75% 的才算章节尾巴，否则说明它是正文前的推荐位，不能切。
  const floor = Math.floor(lines.length * 0.25);
  for (let i = lines.length - 1; i >= floor; i--) {
    const t = lines[i].trim();
    if (!t) continue;
    const nav = (t.includes('上一章') && t.includes('下一章')) || (t.includes('上一页') && t.includes('下一页'));
    if (nav || STRONG_TAIL.test(t)) {
      return lines.slice(0, i).join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    }
  }
  return text;
}

function stripOnce(text) {
  let lines = String(text || '').split('\n');
  const cjkCount = s => (String(s).match(/[\u4e00-\u9fa5]/g) || []).length;
  // 头部：丢掉页面标题、面包屑、工具栏、脚本，直到出现第一行真正的中文正文
  let head = 0;
  while (head < lines.length && head < 80) {
    const t = lines[head].trim();
    if (!t) { head++; continue; }
    if (/^[\s{}()\[\];,.'"→←]*$/.test(t)) { head++; continue; }
    if (CHROME_HEAD.test(t) || SCRIPT_LINE.test(t)) { head++; continue; }
    if (PAGE_TITLE.test(t) || HEAD_UI.test(t) || HEAD_TOOLBAR.test(t)) { head++; continue; }
    // 没有句读的中短行（书名+卷名、作者/分类/时间、字号字体、站点口号）都不是正文
    const noStop = !/[，。！？…」”’]/.test(t);
    // 站点标题/导航一行里常夹着章名和逗号，不必看标点，命中就直接丢
    if (/小说|TXT|电子书|阅读网|书城|下载网/.test(t) && cjkCount(t) < 40) { head++; continue; }
    if ((t.includes('上一章') && t.includes('下一章')) || /章节目录|加入书签|投推荐票/.test(t)) { head++; continue; }
    // 页面顶部的「第N章 章名」标题行（正文里不会以这种短标题开场）
    if (/^第[0-9一二三四五六七八九十百千零〇两]{1,8}[章回节]/.test(t) && cjkCount(t) < 30) { head++; continue; }
    if (noStop && (cjkCount(t) < 20 || /文学/.test(t))) { head++; continue; }
    break;
  }
  lines = lines.slice(head);
  // 尾部：在正文后半段找站点导航/声明行，从这里截断
  const from = Math.floor(lines.length * 0.35);
  for (let i = from; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    const nav = (t.includes('上一章') && t.includes('下一章')) || (t.includes('上一页') && t.includes('下一页'));
    if (nav || CHROME_TAIL.test(t)) { lines = lines.slice(0, i); break; }
    // 连续 3 行以上纯书名，基本就是推荐列表
    const rest = lines.slice(i, i + 4).map(x => x.trim()).filter(Boolean);
    if (rest.length >= 3 && rest.every(x => CHROME_TAIL_HINT.test(x))) { lines = lines.slice(0, i); break; }
  }
  // 少数站把推荐栏/翻页条塞在正文中间：整行都不是正文，逐行剔除（放在尾部截断之后，
  // 否则会把用作截断信号的导航行先删掉，导致尾巴切不干净）
  lines = lines.filter(l => {
    const t = l.trim();
    if (/^随机推荐[:：]/.test(t)) return false;
    if (t.includes('上一章') && t.includes('下一章') && /目录|书签|推荐票/.test(t)) return false;
    return true;
  });
  // 切完尾巴上常挂着 read3(); style_ban2();、「顶点」这类站点小广告，一并去掉
  const TAIL_AD = /^(?:顶点|最新章节|全文阅读|无弹窗|手机阅读|请记住本站|一秒记住|更新最快|[笔必]趣阁|本站网址|。?m\.?|投推荐票|加入书签|牢记网址|全文字更新)/;
  while (lines.length) {
    const last = lines[lines.length - 1].trim();
    if (!last || SCRIPT_LINE.test(last) || CHROME_HEAD.test(last) || CHROME_TAIL.test(last) || TAIL_AD.test(last)
      || /^[《「].{1,40}[》」]$/.test(last)) { lines.pop(); continue; }
    break;
  }
  return lines.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 书源测速 */
export async function testSource(source) {
  const s = parseSource(source.raw);
  // 去掉 @js: 等后置逻辑，仅保留 URL 主体；{{key}} 用测试词替换
  let raw = String(s.searchUrl || '').split('@js:')[0].trim();
  if (/^<js>[\s\S]*<\/js>$/i.test(raw)) {
    try { raw = String(debugRule(raw, '', source.url, '测试').steps?.[0]?.value || ''); } catch {}
  }
  raw = raw.replace(/\{\{key\}\}/g, encodeURIComponent('测试'))
    .replace(/\{\{[^}]+\}\}/g, '1');
  const testUrl = absoluteUrl(raw, source.url);
  if (!testUrl || !/^https?:\/\//i.test(testUrl)) return { ok: false, error: '无有效 searchUrl', ms: 0 };
  const start = Date.now();
  try {
    const { text } = await fetchText(testUrl, { charset: s.charset || '', headers: sourceHeaders(source), timeout: 10000 });
    return { ok: text.length > 0, ms: Date.now() - start, error: '' };
  } catch (e) {
    return { ok: false, ms: Date.now() - start, error: e.message };
  }
}
