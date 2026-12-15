import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import iconv from 'iconv-lite';
import db, { getEffectiveContent } from './db.js';
import { config } from './config.js';
import { searchInSource, fetchBookDetail, fetchBookCover, fetchChapterContent, fetchChapters, testSource, cleanMetaText,
  isValidIntro, isGarbageIntro, fetchCover, inferBookStatus, normalizeBookStatus } from './crawler.js';
import { restoreBook } from './legacy-restore.js';
import { debugRule } from './rule-engine.js';
import { parseLocalBook } from './local-book.js';
import { normalizeCategory, statusFromProgress } from './categories.js';
import { searchOfficialCovers, searchNovelPages, coverFromNovelPage, normTitle, OFFICIAL_SITE_COUNT } from './cover-sites.js';
import { looksLikeCover, looksLikeUsableImage, imageSize } from './image-meta.js';
import { createBackup } from './backup.js';
import { namesByAuthor, authorResultRank } from '../../web/author-search.js';

const app = express();
app.use(express.json({ limit: '20mb' }));

// 站内手改过的字段是权威：自动流程（换源/补全/刷新元信息）写库时，该字段保留原值。
// SQL 里占位符数量与位置不变，参数顺序无需调整。
const keepEdited = (field) =>
  `CASE WHEN instr(','||coalesce(edited_fields,'')||',',',${field},')>0 THEN ${field} ELSE ? END`;
const editedSet = (row) => new Set(String(row?.edited_fields || '').split(',').filter(Boolean));

// 轻量鉴权（可选）
if (config.authEnabled && config.authToken) {
  app.use((req, res, next) => {
    if (req.path === '/api/health' || req.path.startsWith('/assets/')) return next();
    const token = req.headers['x-auth-token'] || req.query.token;
    if (token !== config.authToken) return res.status(401).json({ error: '未授权' });
    next();
  });
}

const upload = multer({ dest: config.cacheDir, limits: { fileSize: config.uploadMaxMB * 1024 * 1024 } });
const ok = (res, data) => res.json({ ok: true, data });
const fail = (res, msg, code = 400) => res.status(code).json({ ok: false, error: msg });

// 换封面/清封面/删书后回收旧图：新图先写盘并落库成功才回收，且只删没有任何书引用的文件。
// 封面名可能是 24/32 位 hex，也可能是自定义名（如 yukaoshou_cover.jpg），
// 所以只做安全校验（纯文件名、图片后缀、确实无书引用），不再按 hex 长度限制。
function gcCoverFile(name) {
  const f = String(name || '').trim();
  if (!f || path.basename(f) !== f || f === '.' || f === '..') return false;
  if (!/\.(?:jpe?g|png|webp)$/i.test(f)) return false;
  if (db.prepare('SELECT 1 FROM books WHERE cover_local=? LIMIT 1').get(f)) return false;
  try { fs.unlinkSync(path.join(config.coverDir, f)); return true; } catch { return false; }
}

// 启动兜底：清理历史遗留、DB 已不引用的孤儿封面（换封面/删书走 gcCoverFile 是主路径，
// 这里兜底清掉正则漏洞等历史原因漏掉的旧图）。只碰 coverDir 内、无书引用的图片文件。
function gcOrphanCovers() {
  let removed = 0;
  try {
    const referenced = new Set(db.prepare("SELECT cover_local FROM books WHERE cover_local<>''").all().map(r => r.cover_local));
    for (const f of fs.readdirSync(config.coverDir)) {
      if (referenced.has(f)) continue;
      if (gcCoverFile(f)) removed++;
    }
  } catch (e) { console.error('孤儿封面清理失败:', e.message); }
  return removed;
}
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// 与已有本地书命名保持一致：《书名》作者：作者.txt
function safeFileName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n\t]/g, '').trim();
}
function localFileName(book) {
  return `《${safeFileName(book.name)}》作者：${safeFileName(book.author || '佚名')}.txt`;
}

// 删除书籍时一并清理它独占的本地 TXT：只碰本地书库/内部书库目录内的文件，
// 且确认没有其他书仍指向同一路径，避免误删用户放在别处的同名小说。
// 在线书若曾「保存到本地书库」也会带 saved_path，所以不能只看 local=1。
function localRemovableFiles(book) {
  const out = [];
  const roots = [path.resolve(config.localBookDir), path.resolve(config.bookDir)];
  const inside = (abs) => roots.some(r => {
    const rel = path.relative(r, abs);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
  const add = (raw, requireLocal) => {
    const f = String(raw || '').trim();
    if (!f || (requireLocal && !book.local)) return;
    const abs = path.resolve(f);
    if (!inside(abs) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return;
    // 其他书通过 saved_path / localfile:// / local:// 引用同一文件时跳过。
    // 必须逐个 path.resolve 后再比：URL 里是正斜杠，path.resolve 结果是反斜杠。
    const refs = db.prepare('SELECT saved_path,book_url FROM books WHERE id<>?').all(book.id);
    const shared = refs.some(x => {
      if (x.saved_path && path.resolve(x.saved_path) === abs) return true;
      const u = String(x.book_url || '');
      if (u.startsWith('localfile://')) return path.resolve(u.slice(12)) === abs;
      if (u.startsWith('local://')) return path.join(config.bookDir, u.slice(8), 'book.txt') === abs;
      return false;
    });
    if (shared) return;
    if (!out.includes(abs)) out.push(abs);
  };
  add(book.saved_path, false);
  add(path.join(config.localBookDir, localFileName(book)), true);
  const m = String(book.book_url || '').match(/^local:\/\/([^/]+)$/);
  if (m) add(path.join(config.bookDir, m[1], 'book.txt'), true);
  return out;
}
function removeLocalBookFiles(book) {
  const removed = [];
  for (const abs of localRemovableFiles(book)) {
    try { fs.unlinkSync(abs); removed.push(abs); }
    catch (e) { console.error('删除本地书文件失败:', abs, e.message); }
    // 内部书库 <hash>/book.txt 删掉后目录就空了，一并回收，避免留下无主空目录
    const parent = path.dirname(abs);
    const rel = path.relative(path.resolve(config.bookDir), parent);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      try { fs.rmdirSync(parent); } catch {}
    }
  }
  return removed;
}

// 显示层只去掉章节首尾多余空行，保留首行缩进、全角空格和段内正常空白；不动数据库里的原文
function cleanChapterDisplay(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t\u3000]*\n)+/, '')
    .replace(/(?:\n[ \t\u3000]*)+$/, '');
}

// 书源标识可能是 URL，也可能是书源内部的键名（如 DragonQuestQBqqnb），
// 统一在这里解析，避免试读/探测/封面代理因为找不到源而报 400。
function resolveSource({ sourceId, origin, originName } = {}) {
  if (sourceId) return db.prepare('SELECT * FROM sources WHERE id=?').get(sourceId) || null;
  if (origin) {
    const byUrl = db.prepare('SELECT * FROM sources WHERE url=?').get(origin);
    if (byUrl) return byUrl;
    const byName = db.prepare('SELECT * FROM sources WHERE name=?').get(origin);
    if (byName) return byName;
  }
  if (originName) return db.prepare('SELECT * FROM sources WHERE name=?').get(originName) || null;
  return null;
}

// 换源/试读兜底：找真正能读到正文的书源。`quality` 模式还会验首章字数并挑最优，
// 避免抓到只有 2 章、正文为空的“假可读”源。
async function findReadableSource(name, excludeId = 0, { limit = 20, timeout = 8000, excludeBookId = 0, quality = false } = {}) {
  const keyword = String(name || '').trim();
  if (!keyword) return null;
  const sources = db.prepare(`SELECT * FROM sources WHERE enabled=1 AND id!=?
    ORDER BY (last_ok=1) DESC, CASE WHEN last_ms>0 THEN last_ms ELSE 999999 END, weight DESC, id LIMIT ?`).all(excludeId, limit);
  const deadline = Date.now() + (quality ? Math.max(10000, timeout * 2) : timeout * 3);
  let cursor = 0, found = null;
  async function worker() {
    while (cursor < sources.length && Date.now() < deadline && !(found && !quality)) {
      const s = sources[cursor++];
      try {
        const r = await searchInSource(s, keyword, Math.min(timeout, 6000));
        const hits = r.books.filter(b => b.name === keyword || (b.name.includes(keyword) && b.name.length - keyword.length <= 4));
        for (const b of (hits.length ? hits : r.books).slice(0, 2)) {
          if (!b.bookUrl || Date.now() > deadline) continue;
          // 同一源同一书地址只能对应一本书，避免绑定时触发 UNIQUE 约束
          if (db.prepare('SELECT id FROM books WHERE source_id=? AND book_url=? AND id!=?').get(s.id, b.bookUrl, excludeBookId)) continue;
          const d = await fetchBookDetail(s, b.bookUrl, '', Math.min(timeout, 6000));
          if (!d.chapters?.length) continue;
          const candidate = { source: s, book: b, chapters: d.chapters, detail: d.detail };
          if (!quality) { found = candidate; return; }
          const first = await fetchChapterContent(s, d.chapters[0].url, 5000);
          if (String(first || '').replace(/\s/g, '').length < 120) continue;
          candidate.content = first;
          candidate.score = d.chapters.length;
          if (!found || candidate.score > found.score) found = candidate;
          if (found.score >= 100) return;
        }
      } catch {}
    }
  }
  await Promise.all(Array.from({ length: 3 }, () => worker()));
  return found;
}

// 书源偶尔把别的书简介挂到当前书名上，含其他书名的一律不采用
function introRelevant(intro, name) {
  const titles = [...String(intro || '').matchAll(/《([^》]{2,30})》/g)].map(m => m[1]);
  return !titles.some(t => t !== name && !name.includes(t) && !t.includes(name));
}

// 封面下载并发上限：NAS 带宽小，同时开太多会把书源搜索挤慢
function makeLimiter(max) {
  let active = 0;
  const waiting = [];
  return async (fn) => {
    if (active >= max) await new Promise(r => waiting.push(r));
    active++;
    try { return await fn(); }
    finally {
      active--;
      const next = waiting.shift();
      if (next) next();
    }
  };
}

// 搜索词变体：很多小说站搜不了带「：」的全名（如「网游：我有超神级天赋」），
// 但搜「我有超神级天赋」就能命中。变体只用来发起搜索，采用与否仍按完整书名严格校验。
function coverKeywords(name) {
  const raw = String(name || '').trim();
  const out = [];
  const add = (s) => { s = String(s || '').trim(); if (s && !out.includes(s)) out.push(s); };
  add(raw);
  const noPunct = raw.replace(/[\s\p{P}\p{S}]+/gu, '');
  add(noPunct);
  const parts = raw.split(/[\s\p{P}\p{S}]+/u).filter(x => x.length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const p of parts.slice(0, 2)) add(p);
  const stripped = noPunct.replace(/^(网游|都市|玄幻|仙侠|修真|科幻|历史|军事|游戏|重生|穿越|末世|洪荒|奇幻|灵异|悬疑)/, '');
  if (stripped.length >= 4) add(stripped);
  return out.slice(0, 5);
}

// 多源收集封面/简介候选：正版源 → 小说书源（全名 + 短名）→ 详情页补图。
// 每张封面都先验真实宽高比、按内容去重，再推给前端。
async function collectMetaCandidates(book, { onCover, onIntro, onDone, limit = 120, budget = 22000, details = true } = {}) {
  const keyword = String(book.name || '').trim();
  const key = normTitle(keyword);
  const author = String(book.author || '').trim();
  if (!keyword) return;
  const variants = coverKeywords(keyword);
  // 必须书名对得上才采用；「同作者的其他书」绝不收，这是上一版 3 张错封面的根源
  const relevant = (b) => {
    const n = normTitle(b.name);
    return n && (n === key || (n.includes(key) && n.length - key.length <= 10));
  };
  // 以小说站为主：只用已验证可用的书源，按权重和响应速度排。
  // 起点/微信读书的归属最明确，仍然优先；豆瓣是出版物站，已不再查询。
  const sources = db.prepare(`SELECT * FROM sources WHERE enabled=1 AND last_ok=1
    ORDER BY weight DESC, CASE WHEN last_ms>0 THEN last_ms ELSE 999999 END, id LIMIT ?`).all(limit);
  const others = db.prepare(`SELECT * FROM sources WHERE enabled=1 AND last_ok<>1
    ORDER BY weight DESC, id LIMIT 40`).all();
  const covers = new Map(), intros = new Map(), seenBooks = new Set();
  const imageHashes = new Set();
  const deadline = Date.now() + budget;
  let searched = OFFICIAL_SITE_COUNT, officialCount = 0;

  const slots = makeLimiter(6);
  const pending = new Set();
  const drains = new Set();
  let inflight = 0;
  const settle = () => (inflight ? new Promise(r => drains.add(r)) : Promise.resolve());
  const pushCover = (item) => {
    if (!item.url || covers.size >= 20) return;
    covers.set(item.url, item);
    onCover?.(item);
  };
  // 站点自带的占位图 URL 一眼可辨，先挡在下载之前
  const PLACEHOLDER = /(?:no[-_]?img|no[-_]?cover|nopic|default|empty|blank|loading|placeholder)/i;
  // 封面必须先过尺寸检查：广告横幅、站点图标、榜单占位图都能通过「文件够大」，
  // 只有真实宽高比能一眼认出它们不是封面；内容哈希再去掉不同 URL 的同一张图。
  const takeCover = (url, meta) => {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u) || u.length > 600 || PLACEHOLDER.test(u) || covers.has(u) || pending.has(u)) return;
    if (covers.size + pending.size >= 34) return;
    pending.add(u); inflight++;
    slots(async () => {
      try {
        const got = await fetchCover(u, meta.sourceUrl);
        const v = got ? looksLikeCover(got.buf) : { ok: false };
        if (v.ok) {
          const hash = crypto.createHash('md5').update(got.buf).digest('hex');
          if (!imageHashes.has(hash)) {
            imageHashes.add(hash);
            if (meta.tier === 'official') officialCount++;
            pushCover({ ...meta, url: u, w: v.size.w, h: v.size.h });
          }
        }
      } catch {}
      pending.delete(u); inflight--;
      if (!inflight) { for (const r of drains) r(); drains.clear(); }
    });
  };
  // 去重时保留换行：起点给的是压平的一段，微信读书同文但有分段，
  // 用 \s 一起抹掉会把分段版当成重复丢掉，用户就只看到没换行的简介。
  const introSeen = new Set();
  const takeIntro = (text, meta, force = false) => {
    if (!isValidIntro(text) || intros.size >= 12) return;
    const k = String(text).replace(/\r/g, '').replace(/[ \t\u3000\p{P}\p{S}]/gu, '');
    if (!k || introSeen.has(k)) return;
    if (!force && !introRelevant(text, keyword)) return;
    introSeen.add(k);
    const item = { text, source: meta.name, tier: meta.tier || 'web' };
    intros.set(k, item); onIntro?.(item);
  };

  // 1) 正版小说站：起点搜索页把书名/作者/封面放在同一节点，归属明确，约 0.5 秒返回
  const SITE_RANK = { '起点中文网': 100, '番茄小说网': 98, '微信读书': 96 };
  const officialJob = (async () => {
    try {
      const items = await searchOfficialCovers(keyword, { timeout: 6000 });
      const perSite = new Map();
      for (const it of items) {
        const n = normTitle(it.name);
        const authorHit = !!(author && it.author && (it.author.includes(author) || author.includes(it.author)));
        if (!(n === key || (n.startsWith(key) && authorHit))) continue;
        const used = perSite.get(it.site) || 0;
        if (used >= 3) continue;
        perSite.set(it.site, used + 1);
        const base = SITE_RANK[it.site] || 85;
        takeCover(it.coverUrl, {
          source: it.site, sourceUrl: it.sourceUrl, tier: 'official',
          score: n === key ? (authorHit ? base : base - 6) : base - 20,
        });
        // 官方渠道的归属已经按「书名+作者」双重校验，不像小说站会挂错简介；
        // 带卷数后缀（如「我不是戏神3」）也直接采信，否则正版简介会被过滤掉。
        if (n === key || (n.startsWith(key) && authorHit)) takeIntro(it.intro, { name: it.site, tier: 'official' }, true);
      }
    } catch {}
  })();

  const webScore = (b) => {
    const n = normTitle(b.name);
    const authorHit = !!(author && b.author && String(b.author).includes(author));
    if (n === key) return authorHit ? 64 : 52;
    return authorHit ? 46 : 40;
  };
  const collectFrom = (r, s) => {
    let hit = false;
    for (const b of (r.books || []).slice(0, 5)) {
      if (!relevant(b)) continue;
      hit = true;
      takeCover(b.coverUrl, { source: s.name, sourceUrl: s.url, tier: 'web', score: webScore(b) });
      takeIntro(b.intro, s);
      const k = s.id + '|' + b.bookUrl;
      if (!seenBooks.has(k)) seenBooks.add(k);
    }
    return hit;
  };
  // 2) 小说书源：同一站点先搜全名，没命中再用短名（番茄/笔趣阁系常因冒号搜不到）。
  //    只要凑够几张就提前结束，不会把 80+ 个站全扫一遍。
  const enough = () => covers.size + pending.size >= 8;
  const queue = (list) => ({ list, i: 0 });
  async function worker(q, until, perTimeout) {
    while (q.i < q.list.length && Date.now() < until && !enough()) {
      const s = q.list[q.i++]; searched++;
      try {
        for (const kw of variants) {
          const r = await searchInSource(s, kw, Math.min(perTimeout, budget));
          if (collectFrom(r, s)) break;
          if (Date.now() >= until || enough()) break;
        }
      } catch {}
    }
  }

  await officialJob;
  await settle();
  const sortedCovers = () => [...covers.values()]
    .sort((a, b) => (b.score || 0) - (a.score || 0) || (b.w * b.h) - (a.w * a.h))
    .slice(0, 24);
  const sourcePhase = Math.min(deadline, Date.now() + (officialCount >= 2 ? 6000 : 9000));
  // 番茄/笔趣阁系转载站常要 5~8 秒才返回，单独给一组并发和更长超时；
  // 其余站 3 秒不回就跳过，避免整批被慢站拖住。
  const priority = sources.filter(s => /唐三|笔趣|歌书|书阁|小说|文学|阅读|书院|书屋/.test(s.name));
  const rest = sources.filter(s => !priority.includes(s));
  const pq = queue(priority), rq = queue(rest);
  await Promise.all([
    ...Array.from({ length: 10 }, () => worker(pq, sourcePhase, 9000)),
    ...Array.from({ length: 14 }, () => worker(rq, sourcePhase, 3000)),
  ]);
  await settle(); // 书源的封面下载先收尾，别让在途请求把补充源挤掉

  // 3) 小说站补充：搜狗结果基本都是笔趣阁/文学站，逐页核对书名和图片 alt 后取图。
  //    这一路专治起点/微信没收录、书源又慢的番茄系小说。
  if (covers.size < 5 && Date.now() < deadline) {
    const novelDeadline = Math.min(deadline, Date.now() + 5000);
    const pages = await searchNovelPages(keyword, author, { timeout: 4000 });
    let pi = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (pi < pages.length && Date.now() < novelDeadline && covers.size < 12) {
        const page = pages[pi++];
        try {
          const left = novelDeadline - Date.now();
          if (left <= 0) break;
          const item = await coverFromNovelPage(page, keyword, { timeout: Math.min(4000, left) });
          if (item) {
            takeCover(item.coverUrl, {
              source: item.site, sourceUrl: item.sourceUrl, tier: 'novel', score: 60,
            });
            takeIntro(item.intro, { name: item.site });
          }
        } catch {}
      }
    }));
  }

  // 4) 命中不多时再看详情页 og:image；归属仍按书名校验，只当「疑似」排在后面
  if (details && covers.size === 0 && Date.now() < deadline) {
    const detailDeadline = Math.min(deadline, Date.now() + 3500);
    const jobs = [...seenBooks].slice(0, 12);
    let di = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (di < jobs.length && Date.now() < detailDeadline && !enough()) {
        const [sid, bookUrl] = jobs[di++].split('|');
        const s = sources.find(x => String(x.id) === sid);
        if (!s) continue;
        try {
          const d = await fetchBookDetail(s, bookUrl, '', 5000);
          // 详情页的 og:image 经常是同站推荐位：必须确认详情页书名就是这本书
          const dn = normTitle(d.detail?.name);
          if (!dn || !(dn === key || (dn.includes(key) && dn.length - key.length <= 10))) continue;
          takeCover(d.detail?.coverUrl, { source: s.name, sourceUrl: s.url, tier: 'detail', score: 55 });
          takeIntro(d.detail?.intro, s);
        } catch {}
      }
    }));
  }
  // 5) 仍然没有结果时，扫一批当前不可用的网站（冷门转载站）
  if (covers.size === 0 && variants.length > 1 && Date.now() < deadline) {
    const fallbackDeadline = Math.min(deadline, Date.now() + 3000);
    let fi = 0;
    await Promise.all(Array.from({ length: 10 }, async () => {
      while (fi < others.length && Date.now() < fallbackDeadline && !enough()) {
        const s = others[fi++]; searched++;
        try {
          const r = await searchInSource(s, variants[1], 3000);
          collectFrom(r, s);
        } catch {}
      }
    }));
  }
  await settle();
  onDone?.({ covers: sortedCovers(), intros: [...intros.values()].slice(0, 12), searched });
}

// 为书籍补齐目录：优先用已关联书源，失败则按书名找可读源并自动绑定。
// 返回 { chapters, source, fallback }，供加入书架、刷新目录、修复阅读共用。
async function ensureChapters(book, { timeout = 8000, limit = 20, bind = true } = {}) {
  // 本地书的正文在本地文件里，绝不能按书名自动切到在线源
  if (book.local) return { chapters: [], source: null, fallback: false };
  let chapters = [];
  let detail = {};
  let source = book.source_id ? db.prepare('SELECT * FROM sources WHERE id=?').get(book.source_id) : null;
  if (source?.raw) {
    try {
      const r = await fetchBookDetail(source, book.book_url, '', timeout);
      detail = r.detail || {};
      chapters = r.chapters || [];
    } catch {}
    if (!chapters.length) { try { chapters = await fetchChapters(source, book.book_url, timeout); } catch {} }
  }
  if (chapters.length) {
    saveChapters(book.id, chapters);
    syncStatusFromChapters(book, chapters, detail);
    return { chapters, source, fallback: false };
  }
  // 已关联书源抓不到目录 → 按书名找可读源
  const alt = await findReadableSource(book.name, source?.id || 0, { limit, timeout, excludeBookId: book.id });
  if (!alt) return { chapters: [], source, fallback: false };
  if (bind) {
    const category = normalizeCategory(book.name, alt.book.kind || book.kind, alt.book.intro || book.intro);
    db.prepare(`UPDATE books SET source_id=?,book_url=?,origin=?,origin_name=?,cover_url=${keepEdited('cover_url')},kind=${keepEdited('kind')},intro=${keepEdited('intro')},author=${keepEdited('author')},total_chapters=?,updated_at=unixepoch() WHERE id=?`)
      .run(alt.source.id, alt.book.bookUrl, alt.book.origin, alt.source.name,
        alt.book.coverUrl || book.cover_url, category, alt.book.intro || book.intro,
        alt.book.author || book.author, alt.chapters.length, book.id);
  }
  saveChapters(book.id, alt.chapters);
  syncStatusFromChapters({ ...book, source_id: alt.source.id }, alt.chapters, alt.detail || {});
  return { chapters: alt.chapters, source: alt.source, fallback: true };
}

// 换源/换书源后重建目录：新目录为准，整本用新源的章节与正文。
// mode='local'（原书是本地书）时保留原有章节正文：本地 TXT 是你自己的内容，换在线源不该把它冲掉，
// 按标题并进新目录，新源多出来的章节补在后面；本地没有的章按新源抓取。
// 其余情况（在线书换源）站内手改一起丢弃：content_local / edited 不再保留，正文改由新源重新抓取。
// 不能只「删未手改章 + INSERT OR IGNORE」：旧章占着原 seq，会把新目录同 seq 的章节挤掉，
// 结果就是换了源阅读时仍是旧内容（尤其改过前几章的书）。
function replaceChaptersKeepingEdits(bookId, chapters, mode = 'none') {
  // 章节标题归一：去掉「第12章 / 第一章 / 第3节」这类序号前缀，再抹掉标点空白，
  // 这样本地 TXT 的「第一章 空屋」和书源的「第1章 空屋」能对上
  const chapterKey = s => {
    const raw = String(s || '').replace(/^\s*第\s*[0-9零一二三四五六七八九十百千万两]+\s*[章节回卷话]\s*/, '');
    const k = raw.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
    if (k) return k;
    return String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  };
  chapters = normalizeChapters(chapters);
  const keepText = mode === 'local';
  const pool = new Map();
  let oldCount = 0;
  if (keepText) {
    const old = db.prepare('SELECT * FROM chapters WHERE book_id=? ORDER BY seq').all(bookId);
    oldCount = old.length;
    for (const c of old) {
      const k = chapterKey(c.title);
      if (!pool.has(k)) pool.set(k, []);
      pool.get(k).push(c);
    }
  }
  let total = 0, kept = 0, extra = 0;
  db.transaction(() => {
    db.prepare('DELETE FROM chapters WHERE book_id=?').run(bookId);
    const ins = db.prepare(`INSERT INTO chapters(book_id,seq,title,url,content,content_local,edited,fetched_at)
      VALUES(?,?,?,?,?,?,?,CASE WHEN ?='' THEN NULL ELSE unixepoch() END)`);
    chapters.forEach((c, i) => {
      const list = keepText ? pool.get(chapterKey(c.title)) : null;
      const old = list?.length ? list.shift() : null;
      if (old) {
        ins.run(bookId, i, c.title, c.url || '', old.content || '', old.content_local ?? null, old.edited ? 1 : 0, c.url || '');
        kept++;
      } else {
        ins.run(bookId, i, c.title, c.url || '', '', null, 0, c.url || '');
      }
      total = i + 1;
    });
    // 本地有、新目录里没有的章节（番外等）：少量才并到末尾，避免丢本地内容；
    // 大面积对不上说明本地和新源的命名体系不同，这时以新源为准，否则整本会重复两遍
    if (keepText) {
      const extras = [...pool.values()].flat();
      const cap = Math.max(1, Math.floor(oldCount * 0.1));
      if (extras.length <= cap) {
        for (const c of extras) {
          ins.run(bookId, total++, c.title, '', c.content || '', c.content_local ?? null, c.edited ? 1 : 0, '');
          kept++; extra++;
        }
      }
    }
    db.prepare('UPDATE books SET total_chapters=?,updated_at=unixepoch() WHERE id=?').run(total, bookId);
  })();
  return { total, kept, extra };
}

// 写入目录（保留已编辑章节，按标题去重避免换源后重复）
// 部分书源的目录是「最新章节在最前」，原样存进去整本书会倒着读。
// 用标题里的章节序号判断：能解析出足够多序号、且整体明显递减，就翻转成正序。
const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNIT = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
function cnToNumber(s) {
  if (/^\d+$/.test(s)) return Number(s);
  let total = 0, section = 0, num = 0;
  for (const ch of s) {
    if (CN_DIGIT[ch] !== undefined) num = CN_DIGIT[ch];
    else if (CN_UNIT[ch]) {
      const u = CN_UNIT[ch];
      if (u === 10000) { total += (section + num) * 10000; section = 0; num = 0; } else { section += (num || 1) * u; num = 0; }
    }
  }
  return total + section + num;
}
const RE_CHAPTER_NO = /第\s*(\d+|[零〇一二三四五六七八九十百千万两]+)\s*[章节回话]/;
function chapterNumberOf(title) {
  const m = RE_CHAPTER_NO.exec(String(title || ''));
  return m ? cnToNumber(m[1]) : 0;
}
// 只在证据充分时判倒序：首屏至少 5 个可解析序号，且 80% 以上相邻递减、首号大于末号
function looksReversedOrder(list) {
  const nums = [];
  for (const c of list.slice(0, 40)) {
    const n = chapterNumberOf(c.title);
    if (n > 0) nums.push(n);
  }
  if (nums.length < 5) return false;
  let down = 0;
  for (let i = 1; i < nums.length; i++) if (nums[i] < nums[i - 1]) down++;
  return down / (nums.length - 1) > 0.8 && nums[0] > nums[nums.length - 1];
}

/**
 * 目录归一：很多书源会在完整目录前面再拼一段「最新章节」区块，同一条目出现两次；
 * 也有书源整份目录是倒序。两者都会让阅读顺序错乱（甚至整本重复）。
 * 先按「地址+标题」去重、保留后出现的那条（完整目录在后），再判断要不要翻转。
 */
function normalizeChapters(list) {
  const lastAt = new Map();
  list.forEach((c, i) => lastAt.set(String(c.url || '') + '|' + String(c.title || ''), i));
  const keep = new Set(lastAt.values());
  let out = list.filter((c, i) => keep.has(i));
  if (!out.length) out = list.slice();
  if (looksReversedOrder(out)) out = out.slice().reverse();
  return out;
}

function saveChapters(bookId, chapters) {
  chapters = normalizeChapters(chapters);
  const before = db.prepare('SELECT book_status,total_chapters FROM books WHERE id=?').get(bookId);
  const ins = db.prepare('INSERT OR IGNORE INTO chapters(book_id,seq,title,url) VALUES(?,?,?,?)');
  db.transaction(() => chapters.forEach((c, i) => ins.run(bookId, i, c.title, c.url)))();
  db.prepare('UPDATE books SET total_chapters=? WHERE id=?').run(chapters.length, bookId);
  if (before?.book_status === '追更' && Number(before.total_chapters) > 0
    && chapters.length > Number(before.total_chapters)) {
    db.prepare('UPDATE books SET has_update=1 WHERE id=?').run(bookId);
  }
}

/**
 * 目录刚刷新/换源完，立刻用同一套完本判定校一次状态。
 * 目的：书完结时不必等后台 6 小时那轮追更检查，点一次「刷新目录」就能从「追更」变「完本」。
 * 人工改过状态（status_auto=2）或 book_status 被手改过的一律不动。
 */
function syncStatusFromChapters(book, chapters, detail = {}) {
  if (!book || book.local || book.status_auto === 2 || !book.source_id) return '';
  if (editedSet(book).has('book_status')) return '';
  const titles = (chapters || []).map(c => c.title);
  if (!titles.length) return '';
  const detected = normalizeBookStatus(detail.bookStatus);
  const verdict = judgeBookStatus(
    { ...book, total_chapters: titles.length },
    detected, titles, detail.latestChapter || book.latest_chapter,
  );
  if (!verdict) return '';
  const extra = verdict === '完本' ? ',has_update=0' : '';
  db.prepare(`UPDATE books SET book_status=?,status_auto=1,last_status_check=unixepoch()${extra}
    WHERE id=? AND status_auto<>2 AND instr(','||coalesce(edited_fields,'')||',',',book_status,')=0`)
    .run(verdict, book.id);
  return verdict;
}

// 把数据库里的章节正文拼成章节标题分段的纯文本（编码由 writeTextKeepEncoding 按原文件决定）
function buildBookText(bookId) {
  const rows = db.prepare('SELECT title,content,content_local,edited FROM chapters WHERE book_id=? ORDER BY seq').all(bookId);
  return rows.map(c => {
    const body = String(getEffectiveContent(c) || '').replace(/\n{3,}/g, '\n\n').trim();
    return `\r\n${String(c.title || '').trim()}\r\n\r\n${body}\r\n`;
  }).join('\r\n');
}

// 按目标文件原有编码写回：原本是 UTF-8 的 txt 就别写成 GB18030，否则本地阅读器会全乱码
function writeTextKeepEncoding(file, text) {
  let enc = 'gb18030';
  let bom = false;
  try {
    const raw = fs.readFileSync(file);
    bom = raw.length > 2 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
    if (raw.length && Buffer.from(raw.toString('utf8'), 'utf8').equals(raw)) enc = 'utf8';
  } catch {}
  const buf = iconv.encode(text, enc);
  fs.writeFileSync(file, bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buf]) : buf);
}

// 本地书编辑后回写：内部副本 + 用户本地书目录中的同名原文件
function syncLocalBookFile(bookId) {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(bookId);
  if (!book) return { written: [] };
  const text = buildBookText(bookId);
  const written = [];
  if (book.local) {
    const dir = String(book.book_url || '').replace(/^local:\/\//, '');
    if (dir) {
      const internal = path.join(config.bookDir, dir, 'book.txt');
      if (fs.existsSync(internal)) { writeTextKeepEncoding(internal, text); written.push(internal); }
    }
  }
  const candidates = [book.saved_path, path.join(config.localBookDir, localFileName(book))].filter(Boolean);
  for (const target of [...new Set(candidates)]) {
    if (fs.existsSync(target)) { writeTextKeepEncoding(target, text); written.push(target); }
  }
  // 刚写回的文件就是站内内容，记下指纹，避免详情页误报「原文件已修改」
  if (book.saved_path) rememberLocalSig(book.id, book.saved_path);
  return { written: [...new Set(written)] };
}

// 原文件指纹：mtime + 大小。用来判断用户在电脑上直接改过 TXT/EPUB，站内还是旧内容。
function localFileSig(file) {
  try { const st = fs.statSync(file); return `${Math.round(st.mtimeMs)}:${st.size}`; } catch { return ''; }
}
function rememberLocalSig(bookId, file) {
  const sig = localFileSig(file);
  if (!sig) return;
  db.prepare(`INSERT INTO settings(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run('localsig:' + bookId, sig);
}
function localFileChanged(book) {
  if (!book?.saved_path) return false;
  const sig = localFileSig(book.saved_path);
  if (!sig) return false;
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get('localsig:' + book.id);
  if (!row) { rememberLocalSig(book.id, book.saved_path); return false; }
  return row.value !== sig;
}

// 章节对齐锚点：剥离编号后的标题文字。本地书优化方承诺「标题文字永不改、只改编号」，
// 编号怎么规范化（中文/阿拉伯/补零/重排）都不该影响对齐，所以用剥离编号后的文字做主键。
// 纯编号无副标题的章节剥离后为空，回退用原文归一，避免全部撞到同一个空 key。
const _normTitle = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
function stripChapterNo(s) {
  let t = String(s || '').trim();
  // 逐层剥离行首编号：第N章节/卷/篇/部、Chapter N、番外N、阿拉伯数字+分隔、中文数字+顿号
  for (let i = 0; i < 6; i++) {
    const before = t;
    t = t
      .replace(/^第\s*[零〇一二两三四五六七八九十百千万\d]+\s*(?:章节|章|卷|篇|部)\s*[:：.、]?\s*/u, '')
      .replace(/^Chapter\s+\d+\s*[:：.、]?\s*/iu, '')
      .replace(/^番外\s*[零〇一二两三四五六七八九十百千万\d]*\s*/u, '番外')
      .replace(/^\d+\s*[.、：:]\s*/, '')
      .replace(/^\d+\s+(?=\S)/, '')
      .replace(/^[零〇一二两三四五六七八九十]+\s*[、.]\s*/, '');
    if (t === before) break;
  }
  return t.trim();
}
function anchorOf(s) {
  const stripped = stripChapterNo(s);
  // 纯编号无副标题（如「第1章」↔「第一章」）：统一占位，按出现顺序对齐。
  // 用 NUL 前缀避免与任何真实标题归一结果冲突。
  return stripped ? _normTitle(stripped) : '\u0000notitle';
}

// 从原文件同步：把磁盘上改过的 TXT/EPUB 重新解析进站内。
// 只动章节，不碰书名/封面/简介；站内手改过的章节一律保留，不会被文件覆盖。
async function syncChaptersFromLocalFile(book, pathOverride = '') {
  // 默认同步本书已绑定的原文件；一键换源里可指定本地书仓中的同名文件作为同步源
  const full = String(pathOverride || book.saved_path || '');
  if (!full || !fs.existsSync(full)) throw new Error('找不到这本书关联的原文件，请先用「检索本地书仓」重新绑定');
  const ext = path.extname(full).toLowerCase();
  if (!['.txt', '.epub'].includes(ext)) throw new Error('仅支持 TXT / EPUB');
  const parsed = await parseLocalBook(full, '', ext, path.basename(full));
  if (!parsed.chapters?.length) throw new Error('原文件未解析出章节，已保持站内内容不变');
  const old = db.prepare('SELECT * FROM chapters WHERE book_id=? ORDER BY seq').all(book.id);
  const edited = old.filter(c => c.edited);
  const editedMap = new Map(edited.map(c => [anchorOf(c.title), c]));

  // 迁移前先记下进度/书签指向的锚点（剥离编号的标题文字）。
  // 优化方会改编号、可能调序补章，但文字不变，靠它把旧序号映射到新序号。
  const seqAnchor = new Map();                       // 旧 seq -> 锚点
  const oldAnchorSeqs = new Map();                   // 锚点 -> 旧 seq 列表（按序，处理重名章节）
  for (const c of old) {
    const seq = Number(c.seq);
    const a = anchorOf(c.title);
    seqAnchor.set(seq, a);
    if (!oldAnchorSeqs.has(a)) oldAnchorSeqs.set(a, []);
    oldAnchorSeqs.get(a).push(seq);
  }
  const progressSeq = Number(book.dur_chapter_index) || 0;
  const bookmarkRows = db.prepare('SELECT id,chapter_seq,title FROM bookmarks WHERE book_id=?').all(book.id);

  let changed = 0, added = 0, kept = 0, removed = 0, total = 0;
  let progressMigrated = 0, bookmarkMigrated = 0;
  db.transaction(() => {
    const pool = new Map();
    for (const c of old) {
      const k = anchorOf(c.title);
      if (!pool.has(k)) pool.set(k, []);
      pool.get(k).push(c);
    }
    const plan = parsed.chapters.map(c => {
      const list = pool.get(anchorOf(c.title));
      return { parsed: c, old: list?.length ? list.shift() : null };
    });
    // 安全阀：文件与站内严重不匹配（如老书曾被按字数兜底切章、或换了套标题体系）时，
    // 大面积增删会重建章节 id、冲掉进度与书签。匹配率过低就拒绝，提示先核对文件，不静默毁数据。
    // 正常场景（改编号/少量调序补章）匹配率接近 100%，不会触发。
    const matched = plan.filter(p => p.old).length;
    if (old.length >= 30 && matched < old.length * 0.5) {
      throw new Error(`原文件与站内章节严重不匹配（仅 ${matched}/${old.length} 章能对上），已取消同步以保护阅读进度和书签。请确认文件是否为这本书的正确版本。`);
    }
    // 先整体挪到负数区，避免改写 seq 时撞 UNIQUE(book_id, seq)
    db.prepare('UPDATE chapters SET seq=-seq-1 WHERE book_id=?').run(book.id);
    const upd = db.prepare(`UPDATE chapters SET seq=?,title=?,content=?,url='',fetched_at=unixepoch(),updated_at=unixepoch() WHERE id=?`);
    const ins = db.prepare(`INSERT INTO chapters(book_id,seq,title,content,url,edited,fetched_at,updated_at)
      VALUES(?,?,?,?,'',0,unixepoch(),unixepoch())`);
    plan.forEach((p, i) => {
      const text = String(p.parsed.content || '').slice(0, 20000);
      if (p.old) {
        if (p.old.edited) {
          // 手改是站点侧权威：优化方重写整本 TXT（转码/去壳/改编号）会让 mtime 必然更新、
          // 内容必然变化，旧逻辑会把这类手改全清掉。这里一律保留 content_local/edited，
          // 只更新 seq/标题/原文基线（原文取文件里的干净版，「恢复原文」仍可用）。
          kept++;
          upd.run(i, p.parsed.title, text, p.old.id);
        } else {
          if (String(p.old.title) !== String(p.parsed.title) || String(p.old.content || '') !== text) changed++;
          upd.run(i, p.parsed.title, text, p.old.id);
        }
      } else {
        ins.run(book.id, i, p.parsed.title, text);
        added++;
      }
    });
    // 原文件里已经没有、但站内手改过的章节留到末尾，避免同步吃掉手改内容
    let tail = plan.length;
    for (const list of pool.values()) {
      for (const c of list) {
        if (editedMap.has(anchorOf(c.title))) { upd.run(tail++, c.title, String(c.content ?? ''), c.id); kept++; }
        else { db.prepare('DELETE FROM chapters WHERE id=?').run(c.id); removed++; }
      }
    }
    total = tail;

    // 新锚点 -> 新 seq 列表（按序），处理重名章节：取旧序号在同名里的第几次出现，映射到新文件里同样第几次。
    const newAnchorSeqs = new Map();
    plan.forEach((p, i) => {
      const a = anchorOf(p.parsed.title);
      if (!newAnchorSeqs.has(a)) newAnchorSeqs.set(a, []);
      newAnchorSeqs.get(a).push(i);
    });
    function mapSeq(oldSeq) {
      const a = seqAnchor.get(oldSeq);
      if (!a) return undefined;
      const occ = (oldAnchorSeqs.get(a) || []).indexOf(oldSeq);
      const ns = newAnchorSeqs.get(a) || [];
      return occ >= 0 && occ < ns.length ? ns[occ] : undefined;
    }
    // 进度：标题文字变了会让前端按 dur_chapter_title 精确匹配失败，序号/标题都要同步更新；
    // 锚点对不上（该章在新文件里被删）时保持原值，不重置为 0。
    const newProgress = mapSeq(progressSeq);
    if (newProgress !== undefined) {
      db.prepare('UPDATE books SET dur_chapter_index=?,dur_chapter_title=? WHERE id=?')
        .run(newProgress, String(plan[newProgress].parsed.title || ''), book.id);
      if (newProgress !== progressSeq) progressMigrated++;
    }
    for (const bm of bookmarkRows) {
      const oldSeq = Number(bm.chapter_seq) || 0;
      const ns = mapSeq(oldSeq);
      if (ns !== undefined) {
        db.prepare('UPDATE bookmarks SET chapter_seq=?,title=? WHERE id=?')
          .run(ns, String(plan[ns].parsed.title || bm.title), bm.id);
        if (ns !== oldSeq) bookmarkMigrated++;
      }
    }

    db.prepare('UPDATE books SET total_chapters=?, updated_at=unixepoch() WHERE id=?').run(total, book.id);
  })();
  // 只有同步本书已绑定的原文件才更新指纹；指定书仓里另一同名文件时不动绑定指纹，
  // 否则详情页拿候选文件的时间戳去比对真正绑定的 saved_path，会误报「原文件有更新」
  if (full === String(book.saved_path || '')) rememberLocalSig(book.id, full);
  return { chapters: total, changed, added, removed, kept, path: full, progressMigrated, bookmarkMigrated };
}


// 非小说书源识别：旧 reader 的 bookSourceType 不可靠（小说常被标成 2/3），
// 因此以「漫画/有声/视频」等名称与地址关键词为准。
const NON_NOVEL_KW = /漫画|comic|manga|动漫|动画|绘本|有声|听书|音频|语音|视频|影视|图库|壁纸|表情|drama|audiobook|有声书/i;
function isNovelSource(s) {
  if (NON_NOVEL_KW.test(String(s?.bookSourceName || ''))) return false;
  if (NON_NOVEL_KW.test(String(s?.bookSourceUrl || ''))) return false;
  return true;
}

// ---------- 健康 ----------
app.get('/api/health', (_, res) => res.json({ ok: true, version: '1.0.0' }));

// ---------- 备份导出 ----------
app.get('/api/backup/export', (req, res) => {
  try {
    const { filename, buffer } = createBackup();
    res.set('Content-Type', 'application/gzip');
    res.set('Content-Disposition', `attachment; filename="${filename}"`);
    res.set('Cache-Control', 'no-store');
    res.send(buffer);
  } catch (e) {
    fail(res, '备份导出失败：' + e.message, 500);
  }
});

// ---------- 书源 ----------
app.get('/api/sources', (_, res) => {
  const rows = db.prepare(`SELECT id,url,name,grp,type,enabled,weight,last_ok,last_ms,updated_at
    FROM sources ORDER BY (last_ok=1) DESC, CASE WHEN last_ms>0 THEN last_ms ELSE 999999 END, weight DESC, id`).all();
  ok(res, rows);
});

app.post('/api/sources/import', async (req, res) => {
  const { json, url, onlyNovel = true } = req.body || {};
  let raw = json;
  if (url) {
    try {
      const r = await fetch(url);
      raw = await r.text();
    } catch (e) { return fail(res, `下载失败: ${e.message}`); }
  }
  let list;
  try { list = JSON.parse(raw); } catch { return fail(res, 'JSON 解析失败'); }
  if (!Array.isArray(list)) list = [list];
  // 从网页（yckceo 之类）复制的书源 JSON 会把 < > & 转成 &lt; &gt; &amp;，
  // 规则里的 <js> 识别不出来、JS 里的 && 变成 &amp;&amp;，源看着有规则其实全失效。
  const unescapeDeep = (v) => {
    if (typeof v === 'string') {
      return v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
    }
    if (Array.isArray(v)) return v.map(unescapeDeep);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = unescapeDeep(x);
      return o;
    }
    return v;
  };
  list = list.map(unescapeDeep);
  const stmt = db.prepare(`INSERT INTO sources(url,name,grp,type,enabled,weight,raw) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(url) DO UPDATE SET name=excluded.name,raw=excluded.raw,updated_at=unixepoch()`);
  let added = 0, skipped = 0;
  const tx = db.transaction(() => {
    for (const s of list) {
      if (!s.bookSourceUrl) continue;
      if (onlyNovel && !isNovelSource(s)) { skipped++; continue; }
      // 归一化地址：旧源常带尾随空格或 # 锚点，避免重复入库
      s.bookSourceUrl = String(s.bookSourceUrl).trim().replace(/#.*$/, '').replace(/\/+$/, '');
      if (!s.bookSourceUrl) continue;
      stmt.run(s.bookSourceUrl, String(s.bookSourceName || s.bookSourceUrl).trim(), s.bookSourceGroup || '',
        s.bookSourceType || 0, s.enabled === false ? 0 : 1, s.weight || 0, JSON.stringify(s));
      added++;
    }
  });
  try { tx(); ok(res, { added, skipped }); } catch (e) { fail(res, e.message); }
});

// 试导入：实际跑一遍搜索→目录→正文，通过后才允许正式导入
app.post('/api/sources/try', async (req, res) => {
  const { raw, keyword = '斗破苍穹' } = req.body || {};
  let s;
  try { s = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return fail(res, '书源 JSON 解析失败'); }
  if (!s?.bookSourceUrl || !s?.searchUrl) return fail(res, '书源缺少 bookSourceUrl 或 searchUrl');
  const source = { url: s.bookSourceUrl, name: s.bookSourceName || s.bookSourceUrl, raw: JSON.stringify(s) };
  const began = Date.now();
  try {
    const r = await searchInSource(source, keyword, 7000);
    const debug = { books: r.books.slice(0, 2).map(b => ({ name: b.name, bookUrl: String(b.bookUrl).slice(0, 120) })), error: r.error || '' };
    if (!r.books.length) return res.status(400).json({ ok: false, error: '搜索无结果' + (r.error ? '：' + r.error : ''), debug });
    let picked = null, detailError = '';
    for (const b of r.books.slice(0, 3)) {
      if (!b.bookUrl) continue;
      const d = await fetchBookDetail(source, b.bookUrl, '', 7000);
      if (d.chapters?.length) { picked = { book: b, detail: d }; break; }
      detailError = d.error || '目录为空';
      debug.detail = { name: d.detail?.name, intro: String(d.detail?.intro || '').slice(0, 60) };
    }
    if (!picked) return res.status(400).json({ ok: false, error: '搜索有结果但抓不到目录：' + detailError, debug });
    const content = await fetchChapterContent(source, picked.detail.chapters[0].url, 7000);
    if (String(content || '').length < 80) return fail(res, '目录有了但首章正文抓不到');
    ok(res, { ok: true, ms: Date.now() - began, name: source.name, chapters: picked.detail.chapters.length, contentLength: String(content).length });
  } catch (e) { fail(res, e.message); }
});

app.put('/api/sources/:id', (req, res) => {
  const { enabled, weight, name, grp, last_ok, last_ms, last_test_at } = req.body || {};
  const sets = [], vals = [];
  for (const [k, v] of Object.entries({ enabled, weight, name, grp, last_ok, last_ms, last_test_at })) {
    if (v !== undefined) { sets.push(`${k}=?`); vals.push(v); }
  }
  if (!sets.length) return fail(res, '无更新字段');
  vals.push(req.params.id);
  db.prepare(`UPDATE sources SET ${sets.join(',')},updated_at=unixepoch() WHERE id=?`).run(...vals);
  ok(res, { updated: true });
});

app.delete('/api/sources/:id', (req, res) => {
  db.prepare('DELETE FROM sources WHERE id=?').run(req.params.id);
  ok(res, { deleted: true });
});

app.post('/api/sources/test/:id', async (req, res) => {
  const row = db.prepare('SELECT * FROM sources WHERE id=?').get(req.params.id);
  if (!row) return fail(res, '书源不存在', 404);
  ok(res, await testSource(row));
});

app.post('/api/sources/clear', (_, res) => {
  db.prepare('DELETE FROM sources').run();
  ok(res, { cleared: true });
});

// 书源去重：按 URL（忽略锚点/尾斜杠）与名称，保留权重高、先导入的
app.post('/api/sources/dedupe', (_, res) => {
  const rows = db.prepare('SELECT id,url,name,weight FROM sources ORDER BY weight DESC,id').all();
  const seenUrl = new Set(), seenName = new Set(), dupIds = [];
  for (const r of rows) {
    const u = String(r.url || '').replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
    const n = String(r.name || '').trim().toLowerCase();
    if (!u || seenUrl.has(u) || (n && seenName.has(n))) { dupIds.push(r.id); continue; }
    seenUrl.add(u); if (n) seenName.add(n);
  }
  const del = db.prepare('DELETE FROM sources WHERE id=?');
  db.transaction(() => dupIds.forEach(id => del.run(id)))();
  ok(res, { removed: dupIds.length });
});

// 批量测速（SSE 流式）：结果落到 sources 表，供批量清理使用
app.get('/api/sources/bench', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  let closed = false;
  req.on('close', () => { closed = true; });
  const send = (ev, d) => { if (!closed) res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`); };
  const rows = db.prepare('SELECT * FROM sources WHERE enabled=1 ORDER BY weight DESC,id').all();
  send('meta', { total: rows.length });
  const upd = db.prepare('UPDATE sources SET last_ok=?,last_ms=?,last_test_at=unixepoch() WHERE id=?');
  let done = 0, cursor = 0, okCount = 0;
  const concurrency = Math.min(config.searchConcurrency, rows.length || 1);
  async function worker() {
    while (cursor < rows.length && !closed) {
      const s = rows[cursor++];
      let r;
      try { r = await testSource(s); } catch (e) { r = { ok: false, ms: 0, error: e.message }; }
      try { upd.run(r.ok ? 1 : 0, r.ms || 0, s.id); } catch {}
      if (r.ok) okCount++;
      done++;
      send('result', { id: s.id, name: s.name, ok: r.ok, ms: r.ms || 0, error: r.error || '' });
      if (done % 10 === 0) send('progress', { done, total: rows.length });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  send('done', { total: rows.length, done, okCount });
  if (!closed) res.end();
});

// 批量清理：删除非小说源 / 测活失败源 / 过慢源
app.post('/api/sources/clean', (req, res) => {
  const { removeFailed = true, removeNonNovel = true, maxMs = 0 } = req.body || {};
  const rows = db.prepare('SELECT id,raw,last_ok,last_ms FROM sources').all();
  const delIds = [], reasons = {};
  for (const r of rows) {
    let reason = '';
    if (removeNonNovel) {
      let s = {}; try { s = JSON.parse(r.raw); } catch {}
      if (!isNovelSource(s)) reason = '非小说';
    }
    if (!reason && removeFailed && r.last_ok === 0) reason = '测活失败';
    if (!reason && maxMs > 0 && r.last_ms > maxMs) reason = '速度慢';
    if (reason) { delIds.push(r.id); reasons[reason] = (reasons[reason] || 0) + 1; }
  }
  const del = db.prepare('DELETE FROM sources WHERE id=?');
  db.transaction(() => delIds.forEach(id => del.run(id)))();
  ok(res, { removed: delIds.length, reasons });
});

// 规则调试
app.post('/api/debug-rule', (req, res) => {
  const { rule, html, url, key } = req.body || {};
  ok(res, debugRule(rule || '', html || '', url || '', key || ''));
});

// ---------- 搜索（SSE 流式） ----------
app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const by = req.query.by === 'author' ? 'author' : 'name';
  const strict = req.query.strict === '1';
  if (!q) return fail(res, by === 'author' ? '请输入作者' : '请输入书名');
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  let closed = false;
  // 客户端断开（含超时/用户离开）立即停止搜索，避免低配设备空转
  req.on('close', () => { closed = true; });
  const send = (event, data) => { if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  // 默认只搜已测可用且响应快的源：160 个源里有 77 个从没成功过，白等 8 秒一个。
  // 实测可用源不足 30 个时才回退到混合列表，all=1 仍可强制全搜。
  const goodSql = `SELECT * FROM sources WHERE enabled=1 AND last_ok=1
    ORDER BY CASE WHEN last_ms>0 THEN last_ms ELSE 999999 END, weight DESC, id`;
  const allSql = `SELECT * FROM sources WHERE enabled=1
    ORDER BY (last_ok=1) DESC, CASE WHEN last_ms>0 THEN last_ms ELSE 999999 END, weight DESC, id`;
  const good = db.prepare(goodSql).all();
  const sourceIds = String(req.query.sources || '').split(',').map(Number).filter(Boolean);
  let sources;
  if (sourceIds.length) {
    // 指定源：加书/修复时直达已验证可读的源，不必扫全库
    const ph = sourceIds.map(() => '?').join(',');
    sources = db.prepare(`SELECT * FROM sources WHERE id IN (${ph}) AND enabled=1`).all(...sourceIds);
  } else if (req.query.all === '1') sources = db.prepare(allSql).all();
  else sources = good.length >= 30 ? good.slice(0, 160) : db.prepare(allSql + ' LIMIT 160').all();
  // 按作者搜两阶段：书源 searchUrl 只认书名关键词，作者名直搜几乎必然落空。
  // 先在本地书仓做「作者→书名」精确映射，用书名去搜；映射不到时退回原逻辑（作者名直搜）。
  // meta 下发 authorNames 让前端 rank 用同一口径，避免后端放行却被前端二次过滤掉。
  const authorNames = by === 'author'
    ? namesByAuthor(db.prepare('SELECT name, author FROM books WHERE in_shelf=1').all(), q)
    : [];
  const searchTerms = (by === 'author' && authorNames.length) ? authorNames : [q];
  send('meta', { total: sources.length, keyword: q, by, strict, scoped: req.query.all !== '1', authorNames, authorTerms: searchTerms });
  let done = 0;
  let cursor = 0;
  const seenBook = new Set();
  const norm = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  const key = norm(q);
  // 搜作者时按作者字段排；强匹配只留完全一致的结果，不返回任何「沾边」的书
  const rank = (b) => {
    if (by === 'author') return authorResultRank(b, key, authorNames);
    const n = norm(b.name);
    if (!n) return 3;
    if (n === key) return 0;
    if (n.startsWith(key)) return 1;
    if (n.includes(key)) return 2;
    return 3;
  };
  const concurrency = Math.min(config.searchConcurrency, sources.length || 1);
  async function worker() {
    while (cursor < sources.length && !closed) {
      const s = sources[cursor++];
      try {
        const began = Date.now();
        // 一名多书时对每个书名各搜一次再合并；并发跑在同一源上，不串行拖慢。
        const termResults = await Promise.all(searchTerms.map(t => searchInSource(s, t, 6000).catch(() => ({ books: [] }))));
        const first = termResults[0] || {};
        const allBooks = [];
        const seenUrl = new Set();
        for (const r of termResults) for (const b of (r.books || [])) {
          const u = b.bookUrl || b.book_url || b.name;
          if (seenUrl.has(u)) continue;
          seenUrl.add(u); allBooks.push(b);
        }
        const latency = first.ms ?? (Date.now() - began);
        let ranked = allBooks.slice().sort((a, b) => rank(a) - rank(b));
        if (strict) ranked = ranked.filter(b => rank(b) === 0);
        else if (by === 'author') ranked = ranked.filter(b => rank(b) <= 2);
        const fresh = [];
        for (const b of ranked) {
          if (fresh.length >= 12) break;
          // 作者模式下按源去重：多源的同名书都要返回，前端同书合并会补成一条（作者/封面互补）。
          const k = by === 'author' ? s.id + '|' + norm(b.name) + '|' + norm(b.author)
                                    : norm(b.name) + '|' + norm(b.author);
          if (seenBook.has(k)) continue;
          seenBook.add(k); fresh.push(b);
        }
        if (fresh.length) send('result', { source: { id: s.id, name: s.name, url: s.url, last_ms: s.last_ms, last_ok: s.last_ok, latency }, books: fresh });
        else send('source', { id: s.id, name: s.name, error: first.error || '无结果', latency });
      } catch (e) {
        send('source', { id: s.id, name: s.name, error: e.message });
      }
      done++;
      send('progress', { done, total: sources.length });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  send('done', { total: sources.length });
  if (!closed) res.end();
});

// ---------- 书籍 ----------
app.get('/api/books', (req, res) => {
  const shelf = req.query.shelf !== '0';
  const rows = db.prepare(`SELECT b.*,s.name AS source_name FROM books b LEFT JOIN sources s ON b.source_id=s.id
    WHERE b.in_shelf=? ORDER BY b.updated_at DESC`).all(shelf ? 1 : 0);
  ok(res, rows);
});

app.get('/api/books/:id', (req, res) => {
  const row = db.prepare(`SELECT b.*,s.name AS source_name FROM books b LEFT JOIN sources s ON b.source_id=s.id WHERE b.id=?`).get(req.params.id);
  if (!row) return fail(res, '书籍不存在', 404);
  ok(res, row);
});

// 加入书架（搜索结果）
app.post('/api/books/add', async (req, res) => {
  const { name, author, kind, intro, coverUrl, bookUrl, origin, originName, sourceId, wordCount, latestChapter, bookStatus } = req.body || {};
  if (!name || !bookUrl) return fail(res, '缺少书名或地址');
  const src = resolveSource({ sourceId, origin, originName });
  // 同一本书在不同书源里 book_url 不同，唯一约束 (source_id,book_url) 挡不住，会加成两本。
  // 按书名（去标点空白后）判重就够了：书源经常把作者抓错（同一本书这个源叫「蚂甲」那个源叫「幼儿园一把手」），
  // 拿作者一起比反而挡不住重复。
  const normName = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  const dup = db.prepare('SELECT id,name,author,source_id,book_url FROM books WHERE in_shelf=1').all()
    .find(b => normName(b.name) === normName(name));
  // 同源同地址不算重复，继续走下面的 upsert（幂等刷新元数据）
  if (dup && !(Number(dup.source_id) === Number(src?.id ?? NaN) && dup.book_url === bookUrl)) {
    return ok(res, { id: dup.id, exists: true, name: dup.name, author: dup.author });
  }
  const category = normalizeCategory(name, kind, intro);
  const detectedStatus = normalizeBookStatus(bookStatus) || inferBookStatus(kind, intro, latestChapter);
  const stmt = db.prepare(`INSERT INTO books(source_id,book_url,origin,origin_name,name,author,kind,intro,cover_url,word_count,latest_chapter,book_status,status_auto,read_status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'未读') ON CONFLICT(source_id,book_url) DO UPDATE SET name=excluded.name,updated_at=unixepoch()`);
  const info = stmt.run(src?.id || null, bookUrl, origin || '', originName || '', name, author || '', category,
    intro || '', coverUrl || '', wordCount || '', latestChapter || '', detectedStatus || '完本', detectedStatus ? 1 : 0);
  const id = info.lastInsertRowid || db.prepare('SELECT id FROM books WHERE book_url=?').get(bookUrl)?.id;
  // 后台拉详情和目录（不阻塞）；原源抓不到目录时自动找可读源绑定
  setImmediate(async () => {
    try {
      const fresh = db.prepare('SELECT * FROM books WHERE id=?').get(id);
      if (fresh?.source_id) {
        const source = db.prepare('SELECT * FROM sources WHERE id=?').get(fresh.source_id);
        if (source?.raw) {
          const r = await fetchBookDetail(source, bookUrl, '', 8000);
          if (r.detail?.name || r.detail?.intro || r.detail?.coverUrl) {
            const current = db.prepare('SELECT * FROM books WHERE id=?').get(id);
            const intro = isValidIntro(r.detail.intro) && introRelevant(r.detail.intro, current.name)
              ? cleanMetaText(r.detail.intro, { keepIndent: true }) : current.intro;
            const cover = /^https?:\/\//i.test(String(r.detail.coverUrl || '')) ? r.detail.coverUrl : current.cover_url;
            db.prepare(`UPDATE books SET author=${keepEdited('author')},intro=${keepEdited('intro')},cover_url=${keepEdited('cover_url')},word_count=?,latest_chapter=? WHERE id=?`)
              .run(r.detail.author || current.author, intro, cover, r.detail.wordCount || current.word_count,
                String(r.detail.latestChapter || '').replace(/\s+/g, ' ').slice(0, 60) || current.latest_chapter, id);
            if (r.detail.bookStatus) {
              db.prepare(`UPDATE books SET book_status=?,status_auto=1 WHERE id=? AND status_auto<>2 AND instr(','||coalesce(edited_fields,'')||',',',book_status,')=0`)
                .run(r.detail.bookStatus, id);
            }
          }
        }
      }
      await ensureChapters(db.prepare('SELECT * FROM books WHERE id=?').get(id), { timeout: 8000, limit: 20 });
    } catch {}
  });
  ok(res, { id });
});

// 元数据更新（封面/简介/类型/作者等）
app.put('/api/books/:id', (req, res) => {
  const body = { ...(req.body || {}) };
  if (body.book_status !== undefined) body.book_status = normalizeBookStatus(body.book_status) || '完本';
  const allowed = ['name', 'author', 'kind', 'intro', 'cover_url', 'cover_local', 'word_count', 'latest_chapter',
    'custom_tag', 'custom_cover', 'custom_intro', 'in_shelf', 'grp', 'read_status', 'book_status'];
  const sets = [], vals = [];
  for (const k of allowed) if (body[k] !== undefined) { sets.push(`${k}=?`); vals.push(body[k]); }
  if (!sets.length) return fail(res, '无更新字段');
  // 记录站内手改字段：只标记值确实变了的字段；此后换源/自动补全/启动清洗都不再动它
  const MANUAL = ['name', 'author', 'kind', 'intro', 'cover_url', 'cover_local', 'book_status'];
  const before = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!before) return fail(res, '书籍不存在', 404);
  const same = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();
  const manualNow = MANUAL.filter(k => body[k] !== undefined && !same(body[k], before[k]));
  if (manualNow.length) {
    const merged = new Set(String(before.edited_fields || '').split(',').filter(Boolean));
    manualNow.forEach(k => merged.add(k));
    sets.push('edited_fields=?');
    vals.push([...merged].join(','));
  }
  if (body.book_status !== undefined) {
    // 人工改过之后不再让书源自动判定覆盖
    sets.push('status_auto=2', 'has_update=0');
  }
  vals.push(req.params.id);
  db.prepare(`UPDATE books SET ${sets.join(',')},updated_at=unixepoch() WHERE id=?`).run(...vals);
  if (body.cover_local !== undefined && before.cover_local && before.cover_local !== body.cover_local) {
    gcCoverFile(before.cover_local);
  }
  ok(res, { updated: true });
});

app.delete('/api/books/:id', (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  // 书删了就别再往本地书库写文件，否则留下没人认领的孤儿 TXT
  const job = saveJobs.get(String(book.id));
  if (job) { job.cancel = true; saveJobs.delete(String(book.id)); }
  const removedFiles = removeLocalBookFiles(book);
  db.prepare('DELETE FROM books WHERE id=?').run(req.params.id);
  if (book.cover_local) gcCoverFile(book.cover_local);
  ok(res, { deleted: true, removedFiles });
});

//---------- 章节 ----------
app.get('/api/books/:id/chapters', (req, res) => {
  const rows = db.prepare('SELECT id,seq,title,url,edited,fetched_at FROM chapters WHERE book_id=? ORDER BY seq').all(req.params.id);
  ok(res, rows);
});

app.post('/api/books/:id/chapters/fetch', async (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  if (book.local) return fail(res, '本地书无需抓取');
  const r = await ensureChapters(book, { timeout: 8000, limit: 24 });
  if (!r.chapters.length) return fail(res, '所有书源均未获取到目录，可到详情「一键换源」手动选择');
  ok(res, { count: r.chapters.length, fallback: r.fallback, source: r.source?.name });
});

// 深度修复：目录有了但正文抓不到（占位/失效源）时，换到真正能抓到目录的源
app.post('/api/books/:id/deep-repair', async (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  if (book.local) return fail(res, '本地书无需换源');
  const alt = await findReadableSource(book.name, book.source_id || 0, { limit: 40, timeout: 7000, excludeBookId: book.id });
  if (!alt) return fail(res, '未找到能正常阅读该书目录的书源');
  let rebuilt = null;
  db.transaction(() => {
    rebuilt = replaceChaptersKeepingEdits(book.id, alt.chapters);
    db.prepare(`UPDATE books SET source_id=?,book_url=?,origin=?,origin_name=?,cover_url=${keepEdited('cover_url')},kind=${keepEdited('kind')},intro=${keepEdited('intro')},author=${keepEdited('author')},total_chapters=?,updated_at=unixepoch() WHERE id=?`)
      .run(alt.source.id, alt.book.bookUrl, alt.book.origin || alt.source.url, alt.source.name,
        alt.detail?.coverUrl || alt.book.coverUrl || book.cover_url,
        normalizeCategory(book.name, alt.detail?.kind || alt.book.kind || book.kind, alt.detail?.intro || alt.book.intro || book.intro),
        alt.detail?.intro || alt.book.intro || book.intro, alt.detail?.author || alt.book.author || book.author,
        rebuilt.total, book.id);
  })();
  syncStatusFromChapters({ ...book, source_id: alt.source.id }, alt.chapters, alt.detail || {});
  ok(res, { count: alt.chapters.length, source: alt.source.name, fallback: true });
});

// 修复阅读：为「有章节数但目录为空」的书重建目录并自动绑定可读源
app.post('/api/books/:id/repair', async (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  if (book.local) return fail(res, '本地书无需修复');
  const r = await ensureChapters(book, { timeout: 8000, limit: 30 });
  if (!r.chapters.length) return fail(res, '未找到能读取该书目录的书源，请手动换源');
  ok(res, { count: r.chapters.length, fallback: r.fallback, source: r.source?.name });
});

app.get('/api/chapters/:id', async (req, res) => {
  const row = db.prepare('SELECT * FROM chapters WHERE id=?').get(req.params.id);
  if (!row) return fail(res, '章节不存在', 404);
  db.prepare('UPDATE books SET has_update=0 WHERE id=? AND has_update<>0').run(row.book_id);
  let content = getEffectiveContent(row);
  // 未缓存且未编辑：尝试在线抓取
  if (!content && row.url) {
    const book = db.prepare('SELECT b.*,s.raw AS source_raw FROM books b LEFT JOIN sources s ON b.source_id=s.id WHERE b.id=?').get(row.book_id);
    if (book?.source_raw) {
      const source = { url: book.origin, name: book.origin_name, raw: book.source_raw };
      content = await fetchChapterContent(source, row.url);
      if (content) db.prepare('UPDATE chapters SET content=?,fetched_at=unixepoch() WHERE id=?').run(content, row.id);
    }
  }
  ok(res, { ...row, content: cleanChapterDisplay(content), original: row.content || '' });
});

// 正文编辑回写（核心功能）
app.put('/api/chapters/:id/content', (req, res) => {
  const { content } = req.body || {};
  if (typeof content !== 'string') return fail(res, '内容必须是字符串');
  const row = db.prepare('SELECT id FROM chapters WHERE id=?').get(req.params.id);
  if (!row) return fail(res, '章节不存在', 404);
  db.prepare('UPDATE chapters SET content_local=?,edited=1,updated_at=unixepoch() WHERE id=?').run(content, row.id);
  const bookId = db.prepare('SELECT book_id FROM chapters WHERE id=?').get(row.id).book_id;
  db.prepare('UPDATE books SET updated_at=unixepoch() WHERE id=?').run(bookId);
  let synced = [];
  try { synced = syncLocalBookFile(bookId).written; } catch (e) { console.error('本地文件回写失败:', e.message); }
  ok(res, { saved: true, synced });
});

// 恢复原文
app.post('/api/chapters/:id/reset', (req, res) => {
  db.prepare('UPDATE chapters SET content_local=NULL,edited=0,updated_at=unixepoch() WHERE id=?').run(req.params.id);
  const row = db.prepare('SELECT book_id FROM chapters WHERE id=?').get(req.params.id);
  let synced = [];
  if (row) { try { synced = syncLocalBookFile(row.book_id).written; } catch {} }
  ok(res, { reset: true, synced });
});

// 目录批量删除（清广告章/推广章）：只删库里的章节记录，不动本地 TXT 源文件
app.post('/api/books/:id/chapters/delete', (req, res) => {
  const ids = (req.body?.ids || []).map(Number).filter(Boolean);
  if (!ids.length) return fail(res, '未选择章节');
  const book = db.prepare('SELECT id FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  const del = db.prepare('DELETE FROM chapters WHERE book_id=? AND id=?');
  let deleted = 0;
  db.transaction(() => { ids.forEach(id => { deleted += del.run(book.id, id).changes; }); })();
  const total = db.prepare('SELECT COUNT(*) c FROM chapters WHERE book_id=?').get(book.id).c;
  db.prepare('UPDATE books SET total_chapters=?,updated_at=unixepoch() WHERE id=?').run(total, book.id);
  ok(res, { deleted, total });
});

// 保存进度
app.put('/api/books/:id/progress', (req, res) => {
  const { chapter_index, chapter_title, pos, ts } = req.body || {};
  const book = db.prepare('SELECT total_chapters,read_status FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  const i = Number(chapter_index) || 0;
  let status = book.read_status || '未读';
  if (book.total_chapters > 0 && i >= book.total_chapters - 1) status = '已读';
  else if (i > 0 && status === '未读') status = '在读';
  // 不传 pos 时只更新章节，保留原章内位置：打开书就把位置清成 0 会让跨设备恢复永远失效
  const sets = ['dur_chapter_index=?', 'dur_chapter_title=?', 'read_status=?', 'progress_at=?', 'updated_at=unixepoch()'];
  const vals = [i, chapter_title || '', status, Number(ts) || Date.now(), req.params.id];
  if (pos !== undefined && pos !== null && pos !== '') {
    sets.push('dur_chapter_pos=?');
    vals.splice(4, 0, Math.max(0, Math.min(1000, Math.round(Number(pos) || 0))));
  }
  db.prepare(`UPDATE books SET ${sets.join(',')} WHERE id=?`).run(...vals);
  ok(res, { saved: true, status });
});

// 书签
app.get('/api/books/:id/bookmarks', (req, res) => ok(res, db.prepare('SELECT * FROM bookmarks WHERE book_id=? ORDER BY created_at DESC').all(req.params.id)));
app.post('/api/books/:id/bookmarks', (req, res) => {
  const { chapter_seq, title, note, pos, quote } = req.body || {};
  const p = Math.max(0, Math.min(1000, Math.round(Number(pos) || 0)));
  const info = db.prepare('INSERT INTO bookmarks(book_id,chapter_seq,title,note,pos,quote) VALUES(?,?,?,?,?,?)')
    .run(req.params.id, chapter_seq || 0, title || '', note || '', p, String(quote || '').slice(0, 200));
  ok(res, { id: info.lastInsertRowid });
});
app.delete('/api/bookmarks/:id', (req, res) => {
  db.prepare('DELETE FROM bookmarks WHERE id=?').run(req.params.id);
  ok(res, { deleted: true });
});

// ---------- 本地书导入 ----------
app.post('/api/import/local', upload.single('file'), async (req, res) => {
  if (!req.file) return fail(res, '未上传文件');
  try {
    // multer 2.x 中文文件名按 latin1 解码，还原为 UTF-8
    let originalName = req.file.originalname;
    // multer 2.x 将 multipart 文件名按 latin1 解码；只要含非 ASCII 就尝试还原
    if (/[^\x00-\x7f]/.test(originalName)) {
      try {
        const fixed = Buffer.from(originalName, 'latin1').toString('utf8');
        if (!fixed.includes('\uFFFD')) originalName = fixed;
      } catch {}
    }
    const ext = path.extname(originalName).toLowerCase() || '.txt';
    const parsed = await parseLocalBook(req.file.path, '', ext, originalName);
    const localDir = path.join(config.bookDir, crypto.randomBytes(8).toString('hex'));
    fs.mkdirSync(localDir, { recursive: true });
    const dest = path.join(localDir, `book${ext}`);
    fs.copyFileSync(req.file.path, dest);
    const info = db.prepare(`INSERT INTO books(name,author,intro,local,book_url,in_shelf) VALUES(?,?,?,1,?,1)`)
      .run(parsed.name, parsed.author, parsed.intro, `local://${path.basename(localDir)}`);
    const bookId = info.lastInsertRowid;
    const ins = db.prepare('INSERT INTO chapters(book_id,seq,title,content) VALUES(?,?,?,?)');
    const tx = db.transaction(() => parsed.chapters.forEach((c, i) => ins.run(bookId, i, c.title, c.content)));
    tx();
    db.prepare('UPDATE books SET total_chapters=? WHERE id=?').run(parsed.chapters.length, bookId);
    ok(res, { id: bookId, name: parsed.name, chapters: parsed.chapters.length });
  } catch (e) {
    fail(res, `导入失败: ${e.message}`);
  } finally {
    if (req.file?.path) fs.rmSync(req.file.path, { force: true });
  }
});

// ---------- 本地书库检索导入 ----------
// 扫描用户已有的小说目录，列出站内尚未加入书架的文件（只读，不改原文件）
// 只扫描用户书仓顶层：default/ 是旧 reader 的内部缓存目录，不算用户的书
function scanLocalLibrary() {
  const dir = config.localBookDir;
  const files = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return { dir, files }; }
  for (const e of entries) {
    if (e.name.startsWith('.') || !e.isFile() || !/\.(txt|epub)$/i.test(e.name)) continue;
    const full = path.join(dir, e.name);
    let st; try { st = fs.statSync(full); } catch { continue; }
    const base = e.name.replace(/\.(txt|epub)$/i, '');
    let name = base, author = '';
    const m = base.match(/[《【]?([^》】]+)[》】]?\s*(?:作者[:：]\s*(.+))?/);
    if (m) { name = (m[1] || base).trim(); author = (m[2] || '').trim(); }
    files.push({ path: full, name, author, size: st.size, mtime: st.mtimeMs });
  }
  return { dir, files };
}

app.get('/api/local-library', (req, res) => {
  const { dir, files } = scanLocalLibrary();
  const existing = db.prepare('SELECT name,author,saved_path,book_url FROM books').all();
  const knownPaths = new Set(existing.map(b => b.saved_path).filter(Boolean));
  const knownUrls = new Set(existing.map(b => b.book_url).filter(Boolean));
  const norm = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  const knownNames = new Set(existing.map(b => norm(b.name) + '|' + norm(b.author)));
  files.forEach(f => {
    f.added = knownPaths.has(f.path) || knownUrls.has('localfile://' + f.path) || knownNames.has(norm(f.name) + '|' + norm(f.author));
  });
  files.sort((a, b) => Number(a.added) - Number(b.added) || a.name.localeCompare(b.name, 'zh'));
  ok(res, { dir, total: files.length, pending: files.filter(f => !f.added).length, files });
});

// 本地书仓批量同步：列出已加入书架的本地书，检测原文件是否被站外改过。
// 直接比对文件指纹(mtime+大小)，不调 localFileChanged 以免无记录时自动写入产生副作用。
app.get('/api/local-library/changes', (req, res) => {
  const rows = db.prepare(`SELECT id,name,author,saved_path,total_chapters
    FROM books WHERE in_shelf=1 AND local=1 AND saved_path IS NOT NULL ORDER BY name`).all();
  const files = rows.map(b => {
    let st = null;
    try { st = fs.statSync(b.saved_path); } catch {}
    const sig = st ? `${Math.round(st.mtimeMs)}:${st.size}` : '';
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get('localsig:' + b.id);
    return {
      id: b.id, name: b.name, author: b.author, path: b.saved_path,
      chapters: b.total_chapters, size: st?.size || 0,
      mtime: st ? Math.round(st.mtimeMs) : 0,
      exists: Boolean(st),
      changed: Boolean(sig && (!row || row.value !== sig)),
    };
  });
  ok(res, {
    dir: config.localBookDir, total: files.length,
    changedCount: files.filter(f => f.changed).length,
    files,
  });
});

// 批量从原文件同步：逐本走安全同步（锚点对齐 / 手改豁免 / 进度书签迁移 / 严重不匹配拦截）。
// 单本失败不影响其余；同步成功会更新该文件指纹，列表里就不再算「有更新」。
app.post('/api/local-library/sync', async (req, res) => {
  let ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
  ids = [...new Set(ids)];
  if (!ids.length) return fail(res, '请选择要同步的书籍');
  if (ids.length > 100) return fail(res, '一次最多同步 100 本，请分批操作');
  const results = [];
  for (const id of ids) {
    const book = db.prepare('SELECT * FROM books WHERE id=? AND in_shelf=1 AND local=1').get(id);
    if (!book) { results.push({ id, name: '', ok: false, error: '书籍不存在或非本地书' }); continue; }
    try {
      const r = await syncChaptersFromLocalFile(book);
      results.push({
        id, name: book.name, ok: true, chapters: r.chapters,
        changed: r.changed, added: r.added, removed: r.removed, kept: r.kept,
      });
    } catch (e) {
      results.push({ id, name: book.name, ok: false, error: e.message });
    }
  }
  ok(res, {
    results, success: results.filter(r => r.ok).length,
    failed: results.filter(r => !r.ok).length,
  });
});

// 一键换源：按书名在本地书仓里找同名 TXT，有则优先用本地书（不改原文件）
// 默认只返回书名完全一致的（去掉标点空白后相等），避免「完美人生」匹配到一堆同人文；
// 找不到时可显式传 exact=0 再要相似书名。
app.get('/api/local-library/match', (req, res) => {
  const q = String(req.query.q || '').trim();
  const norm = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  const key = norm(q);
  if (!key) return ok(res, { matches: [], exact: [], near: [] });
  const author = String(req.query.author || '').trim();
  const aKey = norm(author);
  // 本地书仓的文件常不带作者；能读到作者时同样要求匹配，避免同名不同作者的 TXT
  const authorOk = f => {
    if (!aKey) return true;
    const k = norm(f.author);
    return !k || k === aKey || k.includes(aKey) || aKey.includes(k);
  };
  const { files } = scanLocalLibrary();
  const raw = files.filter(authorOk).map(f => ({ ...f, _k: norm(f.name) }));
  const exact = raw.filter(f => f._k === key);
  const near = raw.filter(f => f._k !== key && (f._k.includes(key) || key.includes(f._k)));
  const wantNear = req.query.exact === '0';
  const strip = ({ _k, ...f }) => f;
  const matches = (wantNear ? [...exact, ...near.slice(0, 10)] : exact).slice(0, 10).map(strip);
  ok(res, {
    matches,
    exact: exact.slice(0, 10).map(strip),
    near: near.slice(0, 10).map(strip),
    similar: wantNear,
  });
});

// 把一本书绑定到本地文件：重建章节、保留编辑与阅读进度，之后不再走在线换源
// nameOnly=true 时按书名合并（忽略作者写法差异），用于本地书库导入去重
async function bindLocalFile(book, full, { nameOnly = false } = {}) {
  const ext = path.extname(full).toLowerCase();
  if (!['.txt', '.epub'].includes(ext)) throw new Error('仅支持 TXT / EPUB');
  const parsed = await parseLocalBook(full, '', ext, path.basename(full));
  if (!parsed.chapters?.length) throw new Error('本地文件未解析出章节');
  // 编辑后的正文在 content_local，content 是书源原文。原来这里取 content，
  // 导致在线书编辑后绑定/存到本地书时被还原成编辑前的内容。
  const edited = db.prepare('SELECT title,content,content_local,edited FROM chapters WHERE book_id=? AND edited=1').all(book.id);
  const editedMap = new Map(edited.map(c => [String(c.title).trim(), String(getEffectiveContent(c) || '')]));
  const used = new Set();
  const norm = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  db.transaction(() => {
    db.prepare('DELETE FROM chapters WHERE book_id=?').run(book.id);
    const ins = db.prepare('INSERT INTO chapters(book_id,seq,title,content,content_local,edited) VALUES(?,?,?,?,?,?)');
    parsed.chapters.forEach((c, i) => {
      const title = String(c.title || '').trim();
      const hasEdit = editedMap.has(title);
      used.add(title);
      ins.run(book.id, i, c.title, String(c.content || '').slice(0, 20000),
        hasEdit ? editedMap.get(title) : null, hasEdit ? 1 : 0);
    });
    edited.forEach((c, i) => {
      const title = String(c.title || '').trim();
      if (!used.has(title)) {
        ins.run(book.id, parsed.chapters.length + i, c.title, '', String(getEffectiveContent(c) || ''), 1);
      }
    });
    // 合并场景沿用原书书名，避免用户看到的标题被本地文件名改写
    const name = nameOnly ? book.name : (parsed.name || book.name);
    db.prepare(`UPDATE books SET name=?,local=1,book_url=?,saved_path=?,source_id=NULL,origin='',origin_name='',
      cover_url=CASE WHEN instr(','||coalesce(edited_fields,'')||',',',cover_url,')>0 THEN cover_url ELSE '' END,kind=?,intro=?,author=?,total_chapters=?,updated_at=unixepoch() WHERE id=?`)
      .run(name, 'localfile://' + full, full, normalizeCategory(name, book.kind, parsed.intro),
        cleanMetaText(book.intro || parsed.intro || '', { keepIndent: true }),
        parsed.author || book.author, parsed.chapters.length, book.id);
  })();
  setImmediate(() => refreshBookMeta(book.id).catch(() => {}));
  rememberLocalSig(book.id, full);
  return { id: book.id, name: book.name, author: parsed.author || book.author, chapters: parsed.chapters.length, path: full };
}

app.post('/api/books/:id/switch-local', async (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  const root = path.resolve(config.localBookDir);
  const full = path.resolve(String(req.body?.path || ''));
  if (!full.startsWith(root + path.sep)) return fail(res, '不在本地书库目录内');
  if (!fs.existsSync(full)) return fail(res, '文件不存在');
  try { ok(res, await bindLocalFile(book, full)); }
  catch (e) { fail(res, e.message); }
});

// 合并站内重名书：保留有阅读进度/手动状态的一本，其余的章节编辑与书签并入后删除
app.post('/api/local-library/merge-duplicates', (_, res) => {
  const norm = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  const rows = db.prepare('SELECT * FROM books WHERE in_shelf=1').all();
  const groups = new Map();
  for (const b of rows) {
    const k = norm(b.name);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(b);
  }
  const merged = [];
  db.transaction(() => {
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      // 优先保留：有阅读进度 > 本地书 > 先加入的
      list.sort((a, b) => (b.dur_chapter_index > 0) - (a.dur_chapter_index > 0)
        || (b.local - a.local) || a.id - b.id);
      const keep = list[0];
      for (const dup of list.slice(1)) {
        const edited = db.prepare('SELECT seq,title,content FROM chapters WHERE book_id=? AND edited=1').all(dup.id);
        for (const c of edited) {
          const same = db.prepare('SELECT id FROM chapters WHERE book_id=? AND title=?').get(keep.id, c.title);
          if (same) db.prepare('UPDATE chapters SET content_local=?,edited=1 WHERE id=?').run(c.content, same.id);
          else db.prepare('INSERT INTO chapters(book_id,seq,title,content,content_local,edited) VALUES(?,?,?,?,?,1)')
            .run(keep.id, c.seq, c.title, '', c.content);
        }
        db.prepare('UPDATE bookmarks SET book_id=? WHERE book_id=?').run(keep.id, dup.id);
        db.prepare('DELETE FROM books WHERE id=?').run(dup.id);
        merged.push({ kept: keep.id, removed: dup.id, name: keep.name });
      }
    }
  })();
  ok(res, { merged });
});

// 批量把选中的本地文件加入书架：按书名合并到已有书，不产生重名副本
app.post('/api/local-library/import', async (req, res) => {
  const paths = Array.isArray(req.body?.paths) ? req.body.paths : [];
  if (!paths.length) return fail(res, '请选择要加入的书籍');
  const root = path.resolve(config.localBookDir);
  const imported = [], errors = [];
  const norm = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  for (const raw of paths) {
    const full = path.resolve(String(raw));
    if (!full.startsWith(root + path.sep)) { errors.push({ path: raw, error: '不在本地书库目录内' }); continue; }
    try {
      if (!fs.existsSync(full)) { errors.push({ path: raw, error: '文件不存在' }); continue; }
      const base = path.basename(full).replace(/\.(txt|epub)$/i, '');
      const parsedName = (base.match(/[《【]?([^》】]+)[》】]?/) || [])[1] || base;
      const existing = db.prepare('SELECT * FROM books WHERE in_shelf=1').all()
        .find(b => norm(b.name) === norm(parsedName));
      if (existing) {
        const r = await bindLocalFile(existing, full, { nameOnly: true });
        imported.push({ ...r, merged: true });
        continue;
      }
      const ext = path.extname(full).toLowerCase();
      const parsed = await parseLocalBook(full, '', ext, path.basename(full));
      const info = db.prepare(`INSERT INTO books(name,author,kind,intro,local,book_url,saved_path,in_shelf,read_status,total_chapters)
        VALUES(?,?,?,?,1,?,?,1,'未读',?)`)
        .run(parsed.name, parsed.author, normalizeCategory(parsed.name, '', parsed.intro),
          cleanMetaText(parsed.intro || '', { keepIndent: true }),
          'localfile://' + full, full, parsed.chapters.length);
      const id = Number(info.lastInsertRowid);
      const ins = db.prepare('INSERT INTO chapters(book_id,seq,title,content) VALUES(?,?,?,?)');
      db.transaction(() => parsed.chapters.forEach((c, i) => ins.run(id, i, c.title, String(c.content || '').slice(0, 20000))))();
      rememberLocalSig(id, full);
      imported.push({ id, name: parsed.name, author: parsed.author, chapters: parsed.chapters.length, path: full });
      setImmediate(() => refreshBookMeta(id).catch(() => {}));
    } catch (e) { errors.push({ path: raw, error: e.message }); }
  }
  ok(res, { imported, errors });
});

// 一键换源：按书名流式搜索所有书源，返回候选
// 默认只返回「书名完全一致」的候选（归一化后相等），同人/续作不混进来；
// 搜不到时可显式传 exact=0 取相似书名，此时同名候选仍排在前面。
app.get('/api/books/:id/candidates', async (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  const q = String(req.query.q || book.name).trim();
  if (!q) return fail(res, '缺少书名');
  const exactOnly = req.query.exact !== '0';
  const norm = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  const key = norm(q);
  // 同名书可能不止一本（同人/续作/不同作者），默认连作者一起卡；
  // 书源没给作者的直接排除，真找不到时前端会提示放宽条件。
  const author = String(req.query.author || '').trim();
  const authorKey = norm(author);
  const bindAuthor = exactOnly && Boolean(authorKey) && req.query.authorStrict !== '0';
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  let closed = false;
  req.on('close', () => { closed = true; });
  const send = (ev, d) => { if (!closed) res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`); };
  const sourceSql = `SELECT * FROM sources WHERE enabled=1
    ORDER BY (last_ok=1) DESC, CASE WHEN last_ms>0 THEN last_ms ELSE 999999 END, weight DESC, id`;
  const sources = req.query.all === '1' ? db.prepare(sourceSql).all()
    : db.prepare(sourceSql + ' LIMIT 160').all();
  send('meta', { total: sources.length, keyword: q, exact: exactOnly, author: bindAuthor ? author : '', scoped: req.query.all !== '1' });
  let done = 0, cursor = 0;
  const concurrency = Math.min(config.searchConcurrency, sources.length || 1);
  const authorMatches = (name) => {
    if (!bindAuthor) return true;
    const k = norm(name);
    if (!k) return false;
    return k === authorKey || k.includes(authorKey) || authorKey.includes(k);
  };
  async function worker() {
    while (cursor < sources.length && !closed) {
      const s = sources[cursor++];
      try {
        const began = Date.now();
        const r = await searchInSource(s, q, 8000);
        const latency = r.ms ?? (Date.now() - began);
        const matches = r.books.filter(b => {
          if (!b.bookUrl) return false;
          if (exactOnly) return norm(b.name) === key && authorMatches(b.author);
          return b.name === q || b.name.includes(q) || q.includes(b.name);
        });
        if (matches.length) {
          // 相似模式下同名候选优先，避免被同名次结果挤掉
          if (!exactOnly) matches.sort((a, b) => (norm(b.name) === key) - (norm(a.name) === key));
          send('result', { source: { id: s.id, name: s.name, last_ms: s.last_ms, last_ok: s.last_ok, latency }, books: matches.slice(0, 5), exact: exactOnly });
        }
      } catch {}
      done++;
      if (done % 20 === 0) send('progress', { done, total: sources.length });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  send('done', { total: sources.length, done });
  if (!closed) res.end();
});

// 执行换源：切换书源并重新抓目录，保留用户已编辑章节
app.post('/api/books/:id/switch-source', async (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  // 本地书也允许换成在线源：只替换站内目录/正文，绝不动磁盘上的 TXT/EPUB。
  // saved_path 保留，随时能用「检索本地书仓」换回原文件；手改章节照旧保留。
  const wasLocal = Boolean(book.local);
  const { sourceId, bookUrl, origin, originName, coverUrl, kind, intro, author } = req.body || {};
  if (!sourceId || !bookUrl) return fail(res, '缺少书源或地址');
  const source = db.prepare('SELECT * FROM sources WHERE id=?').get(sourceId);
  if (!source) return fail(res, '书源不存在', 404);

  // 先抓目录再替换：失败时保留原书章节，绝不让换源把书弄坏
  let usedSource = source;
  let used = { bookUrl, origin: origin || source.url, originName: originName || source.name, coverUrl, kind, intro, author };
  let usedDetail = {};
  let chapters = [];
  try { const r = await fetchBookDetail(source, bookUrl); chapters = r.chapters || []; usedDetail = r.detail || {}; } catch {}
  if (!chapters.length) { try { chapters = await fetchChapters(source, bookUrl); } catch {} }
  let fallback = false;
  if (!chapters.length) {
    const alt = await findReadableSource(book.name, source.id, { excludeBookId: book.id });
    if (!alt) return fail(res, '该书源未获取到目录，原书已保留，请换一个候选');
    usedSource = alt.source;
    used = { bookUrl: alt.book.bookUrl, origin: alt.book.origin, originName: alt.source.name,
      coverUrl: alt.book.coverUrl, kind: alt.book.kind, intro: alt.book.intro, author: alt.book.author };
    usedDetail = alt.detail || {};
    chapters = alt.chapters;
    fallback = true;
  }

  const category = normalizeCategory(book.name,
    usedDetail.kind || used.kind || book.kind,
    usedDetail.intro || used.intro || book.intro);
  const detectedStatus = normalizeBookStatus(usedDetail.bookStatus)
    || inferBookStatus(usedDetail.kind || used.kind || book.kind,
      usedDetail.intro || used.intro || book.intro, usedDetail.latestChapter);
  let rebuilt = null;
  const editsBefore = db.prepare('SELECT COUNT(*) c FROM chapters WHERE book_id=? AND edited=1').get(book.id).c;
  db.transaction(() => {
    // 整份目录按新源重建：本地书保留原有正文，在线书连手改一起换新（见 replaceChaptersKeepingEdits）
    rebuilt = replaceChaptersKeepingEdits(book.id, chapters, wasLocal ? 'local' : 'none');
    // saved_path 一并清空：换到在线源后这本书不再由原 TXT 承载，
    // 否则之后编辑正文会把在线章节写回用户的原文件。原文件仍在书库里，可随时用「检索本地书仓」换回。
    db.prepare(`UPDATE books SET source_id=?,book_url=?,origin=?,origin_name=?,local=0,saved_path=NULL,cover_url=${keepEdited('cover_url')},kind=${keepEdited('kind')},intro=${keepEdited('intro')},author=${keepEdited('author')},total_chapters=?,latest_chapter=?,updated_at=unixepoch() WHERE id=?`)
      .run(usedSource.id, used.bookUrl, used.origin || usedSource.url, used.originName || usedSource.name,
        usedDetail.coverUrl || used.coverUrl || book.cover_url, category,
        usedDetail.intro || used.intro || book.intro,
        usedDetail.author || used.author || book.author,
        rebuilt.total, usedDetail.latestChapter || book.latest_chapter || '', book.id);
    if (detectedStatus) {
      db.prepare(`UPDATE books SET book_status=?,status_auto=1,has_update=0 WHERE id=? AND status_auto<>2 AND instr(','||coalesce(edited_fields,'')||',',',book_status,')=0`)
        .run(detectedStatus, book.id);
    }
  })();
  // 换源后的目录末尾信号更可信：直接按同一套判定复核一次（完本则顺带清掉「已更新」）
  syncStatusFromChapters({ ...book, source_id: usedSource.id }, chapters, usedDetail || {});
  ok(res, {
    count: chapters.length, total: rebuilt?.total ?? chapters.length,
    kept: rebuilt?.kept ?? 0, dropped: wasLocal ? 0 : editsBefore,
    source: usedSource.name, fallback, fromLocal: wasLocal,
  });
});

// 刷新书籍信息：多源交叉验证，只补空值或明显错误的值；书名/类型/人工简介一律不覆盖
// 抽成函数供本地书库导入后自动检索书本信息复用
async function refreshBookMeta(bookId) {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(bookId);
  if (!book) throw new Error('书籍不存在');
  let covers = [], intros = [], searched = 0;
  await collectMetaCandidates(book, {
    limit: 32, budget: 8000, details: false,
    onDone: d => { covers = d.covers; intros = d.intros; searched = d.searched; },
  });
  if (!covers.length && !intros.length) return { searched: 0, introUpdated: false, coverUpdated: false, candidates: 0 };
  const best = intros.slice().sort((a, b) =>
    Math.abs(b.text.length - 260) - Math.abs(a.text.length - 260))[0];
  const sets = [], vals = [];
  let introUpdated = false, coverUpdated = false, coverUrl = book.cover_url;
  if (best?.text && (!book.intro || isGarbageIntro(book.intro))) {
    sets.push(`intro=${keepEdited('intro')}`); vals.push(best.text); introUpdated = true;
  }
  const badCover = !book.cover_url || /too%20many|\/search\/|\/api\/|^\s*$/i.test(String(book.cover_url));
  if (badCover && covers.length) {
    // covers 已按「正版源 → 详情页 → 书源」排序，且都过了尺寸检查，取第一张即可
    const cover = covers[0];
    if (cover) { sets.push(`cover_url=${keepEdited('cover_url')}`); vals.push(cover.url); coverUpdated = true; coverUrl = cover.url; }
  }
  if (sets.length) {
    sets.push('updated_at=unixepoch()'); vals.push(book.id);
    db.prepare(`UPDATE books SET ${sets.join(',')} WHERE id=?`).run(...vals);
  }
  return { searched, introUpdated, coverUpdated, intro: introUpdated ? best.text : book.intro,
    coverUrl, candidates: covers.length };
}

app.post('/api/books/:id/refresh-info', async (req, res) => {
  try {
    const meta = await refreshBookMeta(req.params.id);
    // 顺手复核完本判定：书已完结时不必再等后台 6 小时那轮追更检查
    const status = await refreshBookStatus(req.params.id).catch(() => '');
    ok(res, { ...meta, status });
  } catch (e) { fail(res, e.message); }
});

// 清理数据库里被书源规则抓坏的简介（整页导航/脚本/限流页），站内手写与人工改过的简介不动
app.post('/api/books/clean-intros', (req, res) => {
  const rows = db.prepare('SELECT id,name,intro,edited_fields FROM books').all();
  const bad = rows.filter(b => !editedSet(b).has('intro') && isGarbageIntro(b.intro))
    .map(b => ({ id: b.id, name: b.name, sample: String(b.intro).slice(0, 60) }));
  if (req.body?.apply) {
    db.transaction(() => bad.forEach(b => db.prepare("UPDATE books SET intro='' WHERE id=?").run(b.id)))();
  }
  ok(res, { bad, cleared: req.body?.apply ? bad.length : 0 });
});

// 网络封面/简介候选：SSE 边找边出，前端无需等待全部书源
app.get('/api/books/:id/cover-candidates/stream', async (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  let closed = false;
  req.on('close', () => { closed = true; });
  const send = (event, data) => { if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  await collectMetaCandidates(book, {
    limit: 120, budget: 20000,
    onCover: c => send('cover', c),
    onIntro: i => send('intro', i),
    onDone: d => send('done', d),
  });
  if (!closed) res.end();
});

// 兼容旧调用：一次性返回校验后的候选
app.post('/api/books/:id/cover-candidates', async (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  let covers = [], intros = [], searched = 0;
  await collectMetaCandidates(book, { onDone: d => { covers = d.covers; intros = d.intros; searched = d.searched; } });
  // covers 在收集时已经下载并验过尺寸，这里只做上限裁剪
  ok(res, { covers: covers.slice(0, 14), intros: intros.slice(0, 10), searched });
});

// 用旧 reader 缓存恢复单本书（本地书正文 / 在线书目录）
app.post('/api/books/:id/restore', async (req, res) => {
  try { ok(res, await restoreBook(req.params.id)); }
  catch (e) { fail(res, e.message); }
});

// 批量修复：先旧缓存恢复，再用可用书源重建目录；SSE 进度
app.get('/api/repair-all', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  let closed = false;
  req.on('close', () => { closed = true; });
  const send = (ev, d) => { if (!closed) res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`); };
  const books = db.prepare(`SELECT b.* FROM books b WHERE b.in_shelf=1
    AND NOT EXISTS(SELECT 1 FROM chapters c WHERE c.book_id=b.id)`).all();
  send('meta', { total: books.length });
  let cursor = 0, done = 0;
  async function worker() {
    while (cursor < books.length && !closed) {
      const b = books[cursor++];
      let r = { kind: 'none', count: 0 };
      try {
        r = await restoreBook(b.id);
        const fresh = db.prepare('SELECT * FROM books WHERE id=?').get(b.id);
        if ((r.kind === 'none' || r.kind === 'local-missing') && !fresh?.local) {
          const e = await ensureChapters(fresh, { timeout: 8000, limit: 30 });
          r = { kind: e.chapters.length ? (e.fallback ? 'fallback' : 'online') : 'none',
            count: e.chapters.length, source: e.source?.name || '' };
        }
      } catch (e) { r = { kind: 'failed', count: 0, error: e.message }; }
      done++;
      send('result', { id: b.id, name: b.name, ...r });
      if (done % 5 === 0) send('progress', { done, total: books.length });
    }
  }
  await Promise.all(Array.from({ length: 2 }, () => worker()));
  send('done', { done, total: books.length });
  if (!closed) res.end();
});

// 封面本地化：下载到 coverDir，之后统一走 /api/cover 读取
app.post('/api/books/:id/download-cover', async (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  const target = String(req.body?.url || book.cover_url || '');
  if (!/^https?:\/\//i.test(target)) return fail(res, '没有可下载的封面地址');
  try {
    // 走统一的取图逻辑（带 Referer 链 + 缓存），顺手挡掉横幅和图标
    const got = await fetchCover(target, String(req.body?.sourceUrl || book.origin || ''));
    if (!got) return fail(res, '这个地址取不到图片');
    const v = looksLikeUsableImage(got.buf);
    if (!v.ok) return fail(res, v.reason === 'landscape' ? '这是一张横图，不像封面' : '这张图太小或已损坏');
    const buf = got.buf;
    const ext = got.ct.includes('png') ? '.png' : got.ct.includes('webp') ? '.webp' : '.jpg';
    const name = crypto.randomBytes(12).toString('hex') + ext;
    fs.writeFileSync(path.join(config.coverDir, name), buf);
    db.prepare(`UPDATE books SET cover_local=?,cover_url=?,edited_fields=CASE
      WHEN instr(','||coalesce(edited_fields,'')||',',',cover_url,')>0 THEN edited_fields
      ELSE ltrim(coalesce(edited_fields,'')||',cover_url',',') END,updated_at=unixepoch() WHERE id=?`)
      .run(name, target, book.id);
    // 新图已落库，旧图不再被任何书引用时删掉，避免反复换封面越堆越多
    if (book.cover_local && book.cover_local !== name) gcCoverFile(book.cover_local);
    ok(res, { cover: name });
  } catch (e) { fail(res, e.message); }
});

// 封面代理（去重静态资源）
app.get('/api/cover/:id', (req, res) => {
  const book = db.prepare('SELECT cover_local,cover_url FROM books WHERE id=?').get(req.params.id);
  if (!book) return res.status(404).end();
  if (book.cover_local && fs.existsSync(path.join(config.coverDir, book.cover_local))) {
    return res.sendFile(path.join(config.coverDir, book.cover_local));
  }
  if (book.cover_url && /^https?:\/\//.test(book.cover_url)) {
    return fetch(book.cover_url, { headers: { 'User-Agent': 'Mozilla/5.0' } })
      .then(r => r.arrayBuffer()).then(b => { res.setHeader('Content-Type', 'image/jpeg'); res.send(Buffer.from(b)); })
      .catch(() => res.status(404).end());
  }
  res.status(404).end();
});

// 本地书手动同步：把当前所有章节正文写回本地文件
app.post('/api/books/:id/sync-local', (req, res) => {
  try { ok(res, { synced: syncLocalBookFile(req.params.id).written }); }
  catch (e) { fail(res, e.message); }
});

// 反向同步：原文件在电脑上被改过时，重新解析进站内（手改章节保留、不覆盖）
// 一键换源里可用书仓候选文件作为同步源：传 path 时同样只更新章节、保留进度/手改，不改书名封面绑定。
app.post('/api/books/:id/sync-from-local', async (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  let pathOverride = '';
  if (req.body?.path) {
    const root = path.resolve(config.localBookDir);
    const full = path.resolve(String(req.body.path));
    if (!full.startsWith(root + path.sep)) return fail(res, '不在本地书库目录内');
    if (!fs.existsSync(full)) return fail(res, '文件不存在');
    pathOverride = full;
  }
  try {
    const r = await syncChaptersFromLocalFile(book, pathOverride);
    ok(res, r);
  } catch (e) { fail(res, e.message); }
});

// 本地书库状态：检查同名 TXT 是否已存在
app.get('/api/books/:id/local-file', (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  const file = localFileName(book);
  const target = path.join(config.localBookDir, file);
  const removable = localRemovableFiles(book);
  ok(res, {
    exists: Boolean(fs.existsSync(target) || (book.saved_path && fs.existsSync(book.saved_path))),
    file, dir: config.localBookDir, removable,
    // 原文件被站外修改过 → 详情页提示「从原文件同步」
    changed: localFileChanged(book),
    path: book.saved_path || '',
  });
});

// ---- 保存到本地书库：任务跑在服务端，不受页面连接影响 ----
// 以前写文件和抓正文都绑在这一次 HTTP 请求上，页面一退连接就断、任务跟着停。
// 现在请求只负责「开工」和「查进度」，任务本体独立在后台跑，退出、切后台、换设备都不影响。
const saveJobs = new Map(); // bookId → job
const SAVE_JOB_KEEP_MS = 30 * 60 * 1000;

function saveJobView(job) {
  return {
    running: job.status === 'running',
    status: job.status, done: job.done, total: job.total,
    file: job.file, count: job.count, error: job.error,
    startedAt: job.startedAt, finishedAt: job.finishedAt,
  };
}

// 完整导出：UTF-8 无 BOM + CRLF + 章节标题，与全站编码标准统一
async function runSaveLocal(job) {
  try {
    let chapters = db.prepare('SELECT * FROM chapters WHERE book_id=? ORDER BY seq').all(job.bookId);
    const source = db.prepare('SELECT * FROM sources WHERE id=?').get(job.sourceId);
    if (!chapters.length && source?.raw) {
      try {
        const list = await fetchChapters(source, job.bookUrl);
        const ins = db.prepare('INSERT OR IGNORE INTO chapters(book_id,seq,title,url) VALUES(?,?,?,?)');
        db.transaction(() => list.forEach((c, i) => ins.run(job.bookId, i, c.title, c.url)))();
        db.prepare('UPDATE books SET total_chapters=? WHERE id=?').run(list.length, job.bookId);
        chapters = db.prepare('SELECT * FROM chapters WHERE book_id=? ORDER BY seq').all(job.bookId);
      } catch {}
    }
    if (!chapters.length) throw new Error('没有可保存的章节');
    job.total = chapters.length;

    const contents = new Array(chapters.length).fill('');
    let cursor = 0;
    async function worker() {
      while (cursor < chapters.length && !job.cancel) {
        const i = cursor++;
        const ch = chapters[i];
        let text = getEffectiveContent(ch);
        if (!text && ch.url && source?.raw) {
          try {
            text = await fetchChapterContent({ url: source.url, name: source.name, raw: source.raw }, ch.url);
            if (text) db.prepare('UPDATE chapters SET content=?,fetched_at=unixepoch() WHERE id=?').run(text, ch.id);
          } catch {}
        }
        contents[i] = text || '';
        job.done++;
      }
    }
    await Promise.all(Array.from({ length: 3 }, () => worker()));
    if (job.cancel) { job.status = 'cancelled'; job.finishedAt = Date.now(); return; }

    const body = chapters.map((c, i) => `\r\n${String(c.title || '').trim()}\r\n\r\n${String(contents[i]).replace(/\n{3,}/g, '\n\n').trim()}\r\n`).join('\r\n');
    const tmp = `${job.target}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, Buffer.from(body, 'utf8'));
      fs.renameSync(tmp, job.target);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw e;
    }
    // 写盘成功就把这本书切成「本地书」：正文就在这个 TXT 上，不再依赖在线书源。
    // 目录与章节一律不动（这份 TXT 正是从当前章节导出的），章节 id、阅读进度、
    // 书签、手改全部原样保留——不能像换源那样重建目录，否则旧章节 id 全失效。
    db.prepare(`UPDATE books SET saved_path=?, local=1, source_id=NULL, origin='', origin_name='',
      book_url=?, total_chapters=?, has_update=0, updated_at=unixepoch() WHERE id=?`)
      .run(job.target, 'localfile://' + job.target, chapters.length, job.bookId);
    job.count = chapters.length;
    job.status = 'done';
    job.finishedAt = Date.now();
  } catch (e) {
    job.status = 'error';
    job.error = e.message;
    job.finishedAt = Date.now();
  }
}

function startSaveLocal(book, replace) {
  const key = String(book.id);
  const running = saveJobs.get(key);
  if (running && running.status === 'running') return { job: running, reused: true };
  const file = localFileName(book);
  const target = path.join(config.localBookDir, file);
  if (fs.existsSync(target) && !replace) throw new Error('本地书库已有同名文件，请点「替换本地书籍」');
  fs.mkdirSync(config.localBookDir, { recursive: true });
  const job = {
    bookId: book.id, sourceId: book.source_id, bookUrl: book.book_url,
    file, target, status: 'running',
    done: 0, total: Number(book.total_chapters) || 0, count: 0, error: '',
    startedAt: Date.now(), finishedAt: 0, cancel: false,
  };
  saveJobs.set(key, job);
  // 后台跑：不 await、不绑 res，任务不会因为客户端离开而中断
  runSaveLocal(job).catch(e => { job.status = 'error'; job.error = e.message; job.finishedAt = Date.now(); });
  const t = setTimeout(() => {
    const cur = saveJobs.get(key);
    if (cur === job && job.status !== 'running') saveJobs.delete(key);
  }, SAVE_JOB_KEEP_MS);
  t.unref?.();
  return { job, reused: false };
}

app.post('/api/books/:id/save-local', (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  const replace = req.body?.replace === true || req.query.replace === '1';
  try {
    const { job, reused } = startSaveLocal(book, replace);
    ok(res, { ...saveJobView(job), reused });
  } catch (e) { fail(res, e.message); }
});

// 进度查询：页面重进、刷新、换设备都靠它把进度条接回去
app.get('/api/books/:id/save-local/status', (req, res) => {
  const job = saveJobs.get(String(req.params.id));
  if (!job) return ok(res, { running: false, status: 'idle', done: 0, total: 0 });
  ok(res, saveJobView(job));
});

app.post('/api/books/:id/save-local/stop', (req, res) => {
  const job = saveJobs.get(String(req.params.id));
  if (!job || job.status !== 'running') return ok(res, saveJobView(job || { status: 'idle', done: 0, total: 0 }));
  job.cancel = true;
  ok(res, saveJobView(job));
});

// 搜索结果封面代理：书源封面常带防盗链，浏览器直连会失败，改由服务端带 Referer 获取
app.get('/api/remote-cover', async (req, res) => {
  const url = String(req.query.url || '');
  if (!/^https?:\/\//i.test(url)) return res.status(400).end();
  const src = resolveSource({ sourceId: req.query.sourceId });
  const got = await fetchCover(url, src?.url || '');
  if (!got) return res.status(404).end();
  res.setHeader('Content-Type', got.ct);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(got.buf);
});

// 搜书结果封面补全：不少书源的搜索页不带封面，或给的是详情页地址而非图片地址；
// 加入书架后能看到封面，是因为加书时会抓详情页。这里按需为单本补封面：
// 先只抓书源详情页取封面，再按书名到正版站兜底，结果缓存避免反复抓取。
// 整体设 8 秒上限：超时先回空，后台查完仍会写缓存，下次搜索直接命中。
const searchCoverCache = new Map();
const searchCoverPending = new Map();
const SEARCH_COVER_DEADLINE = 8000;
app.post('/api/search-cover', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const author = String(req.body?.author || '').trim();
  const bookUrl = String(req.body?.bookUrl || '').trim();
  const sourceId = req.body?.sourceId;
  if (!name && !bookUrl) return ok(res, { coverUrl: '' });
  const cacheKey = `${sourceId || ''}|${bookUrl}|${name}`;
  const hit = searchCoverCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 6 * 3600 * 1000) return ok(res, hit.data);
  // 同一本书的并发请求共用一次查询，避免前端重试时重复压书源
  if (searchCoverPending.has(cacheKey)) return ok(res, await searchCoverPending.get(cacheKey));
  const job = (async () => {
    try {
      const usable = async (u, refUrl) => {
        if (!/^https?:\/\//i.test(String(u || ''))) return false;
        // 只试两种 Referer 组合、单次 2.6 秒：这是展示用补图，宁可快退也不能拖住页面
        const got = await fetchCover(u, refUrl, { timeout: 2600, maxTries: 2 });
        return !!(got && looksLikeCover(got.buf).ok);
      };
      let coverUrl = '';
      // 1) 书源详情页：搜索页漏掉的封面大多在详情页里（只抓详情页，不拉目录）
      const source = bookUrl ? resolveSource({ sourceId }) : null;
      if (source && /^https?:\/\//i.test(bookUrl)) {
        try {
          const u = String(await fetchBookCover(source, bookUrl, 4000) || '').trim();
          if (u && u !== bookUrl && await usable(u, source.url || '')) coverUrl = u;
        } catch {}
      }
      // 2) 正版小说站按书名兜底：只认书名完全一致的结果，避免挂错封面
      if (!coverUrl && name) {
        try {
          const key = normTitle(name);
          const items = await searchOfficialCovers(name, { timeout: 3000 });
          const same = items.filter(it => normTitle(it.name) === key);
          const pick = same.find(it => author && it.author && (it.author.includes(author) || author.includes(it.author))) || same[0];
          if (pick && await usable(pick.coverUrl, pick.sourceUrl || '')) coverUrl = pick.coverUrl;
        } catch {}
      }
      const data = { coverUrl };
      searchCoverCache.set(cacheKey, { at: Date.now(), data });
      if (searchCoverCache.size > 2000) {
        const stale = [...searchCoverCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 500);
        for (const [k] of stale) searchCoverCache.delete(k);
      }
      return data;
    } finally {
      searchCoverPending.delete(cacheKey);
    }
  })();
  searchCoverPending.set(cacheKey, job);
  const timeout = new Promise(r => setTimeout(() => r(null), SEARCH_COVER_DEADLINE));
  try {
    const data = await Promise.race([job, timeout]);
    ok(res, data || { coverUrl: '' });
  } catch { ok(res, { coverUrl: '' }); }
});

// 搜索结果可用性探测：抓目录得到章数/最后章，结果内存缓存，前端按需调用
const probeCache = new Map();
app.post('/api/probe', async (req, res) => {
  const { bookUrl, origin, originName, sourceId, name } = req.body || {};
  if (!bookUrl) return fail(res, '缺少书籍地址');
  const source = resolveSource({ sourceId, origin, originName });
  if (!source) return fail(res, '书源不存在');
  const cacheKey = `${source.id}|${bookUrl}`;
  const hit = probeCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return ok(res, hit.data);
  const began = Date.now();
  let data = { chapters: 0, lastChapter: String(name || ''), ms: 0, ok: false, source: source.name };
  try {
    const r = await fetchBookDetail(source, bookUrl, '', 7000);
    const list = r.chapters || [];
    data = {
      chapters: list.length,
      lastChapter: list.length ? list[list.length - 1].title : (r.detail?.latestChapter || ''),
      ms: Date.now() - began, ok: list.length > 0, source: source.name,
    };
  } catch {}
  probeCache.set(cacheKey, { at: Date.now(), data });
  ok(res, data);
});

// 试读：只取书籍信息、目录与首章正文，不写书架、不写数据库
app.post('/api/preview', async (req, res) => {
  const { bookUrl, origin, originName, sourceId, name } = req.body || {};
  if (!bookUrl) return fail(res, '缺少书籍地址');
  const source = resolveSource({ sourceId, origin, originName });
  if (!source) return fail(res, '书源不存在');
  try {
    let usedSource = source;
    let usedBook = { bookUrl, origin: source.url, originName: source.name, sourceId: source.id };
    let r = await fetchBookDetail(source, bookUrl, '', 6000);
    let chapters = r.chapters || [];
    let first = chapters.length ? await fetchChapterContent(source, chapters[0].url, 6000) : '';
    const short = t => String(t || '').replace(/\s/g, '').length < 120;
    // API 型地址常常抓不到目录，或目录有了但正文为空：自动换到真正能读的书源
    if (!chapters.length || short(first)) {
      const alt = await findReadableSource(r.detail?.name || name, source.id,
        { limit: 18, timeout: 6000, quality: true });
      if (alt) {
        usedSource = alt.source;
        usedBook = alt.book;
        r = { detail: alt.detail || {}, chapters: alt.chapters };
        chapters = alt.chapters;
        first = alt.content;
      }
    }
    if (!chapters.length) return fail(res, '该源未获取到目录，且未找到可用替代源');
    if (short(first)) return fail(res, '已找到目录，但首章正文暂不可用，请换一个结果试读');
    const detail = { ...(r.detail || {}) };
    detail.name = detail.name || String(name || '').trim();
    detail.intro = isValidIntro(detail.intro) && introRelevant(detail.intro, detail.name)
      ? cleanMetaText(detail.intro, { keepIndent: true }) : '';
    detail.kind = normalizeCategory(detail.name, detail.kind, detail.intro);
    ok(res, {
      detail,
      chapters: chapters.slice(0, 30),
      content: String(first).slice(0, 6000),
      source: { id: usedSource.id, name: usedSource.name, url: usedSource.url },
      addBook: {
        name: detail.name, author: detail.author || '', kind: detail.kind, intro: detail.intro || '',
        coverUrl: /^https?:\/\//i.test(String(detail.coverUrl || '')) ? detail.coverUrl : '',
        bookUrl: usedBook.bookUrl, sourceId: usedSource.id,
        origin: usedBook.origin || usedSource.url, originName: usedSource.name,
      },
    });
  } catch (e) { fail(res, e.message); }
});

// 试读取指定章节正文（凭书源地址+章节地址，不写库），供试读阅读器翻章
app.post('/api/preview/chapter', async (req, res) => {
  const { chapterUrl, origin, originName, sourceId } = req.body || {};
  if (!chapterUrl) return fail(res, '缺少章节地址');
  const source = resolveSource({ sourceId, origin, originName });
  if (!source) return fail(res, '书源不存在');
  try {
    const content = await fetchChapterContent(source, chapterUrl, 7000);
    ok(res, { content, source: source.name });
  } catch (e) { fail(res, e.message); }
});

// 试读直接用正式阅读器：临时写入一本 in_shelf=0 的书，退出未加入则删除
app.post('/api/preview/open', async (req, res) => {
  const { bookUrl, origin, originName, sourceId, name, author, kind, intro, coverUrl } = req.body || {};
  if (!bookUrl || !name) return fail(res, '缺少书籍信息');
  const source = resolveSource({ sourceId, origin, originName });
  if (!source) return fail(res, '书源不存在');
  try {
    const existing = db.prepare(`SELECT id FROM books WHERE in_shelf=1 AND
      ((source_id=? AND book_url=?) OR (name=? AND author=?)) LIMIT 1`)
      .get(source.id, bookUrl, name, author || '');
    if (existing) {
      let rows = db.prepare('SELECT id FROM chapters WHERE book_id=? ORDER BY seq LIMIT 1').all(existing.id);
      if (!rows.length) { await ensureChapters(db.prepare('SELECT * FROM books WHERE id=?').get(existing.id)); rows = db.prepare('SELECT id FROM chapters WHERE book_id=? ORDER BY seq LIMIT 1').all(existing.id); }
      return ok(res, { id: existing.id, chapterId: rows[0]?.id || 0, existing: true });
    }
    let usedSource = source;
    let usedBook = { bookUrl, origin: source.url, originName: source.name };
    let r = await fetchBookDetail(source, bookUrl, '', 8000);
    let chapters = r.chapters || [];
    const short = t => String(t || '').replace(/\s/g, '').length < 120;
    let first = chapters.length ? await fetchChapterContent(source, chapters[0].url, 7000) : '';
    if (!chapters.length || short(first)) {
      const alt = await findReadableSource(r.detail?.name || name, source.id,
        { limit: 18, timeout: 7000, quality: true });
      if (alt) {
        usedSource = alt.source; usedBook = alt.book;
        r = { detail: alt.detail || {}, chapters: alt.chapters };
        chapters = alt.chapters; first = alt.content;
      }
    }
    if (!chapters.length) return fail(res, '该源未获取到目录，且未找到可用替代源');
    const detail = r.detail || {};
    const detectedStatus = normalizeBookStatus(detail.bookStatus)
      || inferBookStatus(detail.kind || kind, detail.intro || intro, detail.latestChapter);
    // 同名试读只保留最新一份，避免 UNIQUE(source_id,book_url) 冲突与残留
    db.prepare("DELETE FROM books WHERE in_shelf=0 AND preview_session<>'' AND (name=? OR created_at<unixepoch()-3600)")
      .run(detail.name || name);
    const session = crypto.randomUUID();
    const info = db.prepare(`INSERT INTO books(source_id,book_url,origin,origin_name,name,author,kind,intro,cover_url,
      word_count,latest_chapter,total_chapters,in_shelf,preview_session,book_status,status_auto)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?)`)
      .run(usedSource.id, usedBook.bookUrl, usedBook.origin || usedSource.url, usedSource.name,
        detail.name || name, detail.author || author || '',
        normalizeCategory(detail.name || name, detail.kind || kind, detail.intro || intro),
        isValidIntro(detail.intro) ? cleanMetaText(detail.intro, { keepIndent: true }) : (intro || ''),
        /^https?:\/\//i.test(String(detail.coverUrl || '')) ? detail.coverUrl : (coverUrl || ''),
        detail.wordCount || '', String(detail.latestChapter || '').slice(0, 60), chapters.length, session,
        detectedStatus || '完本', detectedStatus ? 1 : 0);
    const id = Number(info.lastInsertRowid);
    saveChapters(id, chapters);
    if (first) db.prepare('UPDATE chapters SET content=?,fetched_at=unixepoch() WHERE book_id=? AND seq=0').run(String(first).slice(0, 20000), id);
    const row = db.prepare('SELECT id FROM chapters WHERE book_id=? ORDER BY seq LIMIT 1').get(id);
    ok(res, { id, chapterId: row?.id || 0, session, chapters: chapters.length, source: usedSource.name });
  } catch (e) { fail(res, e.message); }
});

// 退出试读：只删临时书，不动正式书架
app.post('/api/preview/:id/close', (req, res) => {
  const { session } = req.body || {};
  const r = db.prepare("DELETE FROM books WHERE id=? AND preview_session=? AND in_shelf=0").run(req.params.id, session || '');
  ok(res, { removed: r.changes });
});

// 试读中点加入书架：转为正式书籍
app.post('/api/preview/:id/join', (req, res) => {
  const { session } = req.body || {};
  const r = db.prepare("UPDATE books SET in_shelf=1,preview_session='',read_status='未读',updated_at=unixepoch() WHERE id=? AND preview_session=?")
    .run(req.params.id, session || '');
  if (!r.changes) return fail(res, '试读记录已失效，请重新试读');
  setImmediate(() => { refreshBookStatus(req.params.id).catch(() => {}); refreshBookMeta(req.params.id).catch(() => {}); });
  ok(res, { id: Number(req.params.id) });
});

// 单独校一次完本/追更：目录末尾的完本感言/大结局优先于详情页状态文案；人工改过的不覆盖
async function refreshBookStatus(bookId) {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(bookId);
  if (!book || book.local || book.status_auto === 2 || !book.source_id) return '';
  const source = db.prepare('SELECT * FROM sources WHERE id=?').get(book.source_id);
  if (!source?.raw) return '';
  try {
    const r = await fetchBookDetail(source, book.book_url, '', 8000);
    const detected = normalizeBookStatus(r.detail?.bookStatus);
    const verdict = judgeBookStatus(book, detected, (r.chapters || []).map(c => c.title),
      r.detail?.latestChapter || book.latest_chapter);
    if (verdict) {
      const extra = verdict === '完本' ? ',has_update=0' : '';
      db.prepare(`UPDATE books SET book_status=?,status_auto=1,last_status_check=unixepoch()${extra}
        WHERE id=? AND status_auto<>2 AND instr(','||coalesce(edited_fields,'')||',',',book_status,')=0`)
        .run(verdict, bookId);
    }
    return verdict;
  } catch { return ''; }
}

// 手动校正单本状态（详情页「刷新书籍信息」与批量追更检查共用同一套判定）
app.post('/api/books/:id/status/refresh', async (req, res) => {
  try { ok(res, { status: await refreshBookStatus(req.params.id) }); }
  catch (e) { fail(res, e.message); }
});

// 整书离线缓存：把所有未缓存章节正文抓到本地库，低并发可中断
async function cacheAllChapters(bookId, { onProgress } = {}) {
  const book = db.prepare('SELECT b.*,s.raw AS source_raw FROM books b LEFT JOIN sources s ON b.source_id=s.id WHERE b.id=?').get(bookId);
  if (!book) throw new Error('书籍不存在');
  if (book.local) return { total: 0, cached: 0, failed: 0, local: true };
  if (!book.source_raw) throw new Error('该书没有可用书源');
  const rows = db.prepare("SELECT id,url FROM chapters WHERE book_id=? AND (content IS NULL OR content='') AND edited=0 ORDER BY seq").all(bookId);
  const source = { url: book.origin, name: book.origin_name, raw: book.source_raw };
  const total = rows.length;
  let cursor = 0, cached = 0, failed = 0, stopped = false;
  const upd = db.prepare('UPDATE chapters SET content=?,fetched_at=unixepoch() WHERE id=?');
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (cursor < rows.length && !stopped) {
      const row = rows[cursor++];
      try {
        const content = await fetchChapterContent(source, row.url, 8000);
        if (content) { upd.run(String(content).slice(0, 20000), row.id); cached++; }
        else failed++;
      } catch { failed++; }
      onProgress?.({ done: cached + failed, total, cached, failed });
    }
  }));
  return { total, cached, failed };
}

app.post('/api/books/:id/cache', async (req, res) => {
  try { ok(res, await cacheAllChapters(req.params.id)); }
  catch (e) { fail(res, e.message); }
});

app.get('/api/books/:id/cache/stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  let closed = false;
  req.on('close', () => { closed = true; });
  const send = (event, data) => { if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  try {
    const r = await cacheAllChapters(req.params.id, { onProgress: d => send('progress', d) });
    send('done', r);
  } catch (e) { send('error', { message: e.message }); }
  if (!closed) res.end();
});

// 缓存占用统计：只算「已抓取正文」，编辑内容在 content_local，不受清理影响
function chapterCacheStats(bookId) {
  const book = db.prepare('SELECT local,total_chapters FROM books WHERE id=?').get(bookId);
  if (!book) return null;
  const row = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN content IS NOT NULL AND content<>'' THEN 1 ELSE 0 END) AS cached,
      SUM(CASE WHEN content IS NOT NULL AND content<>'' THEN LENGTH(content) ELSE 0 END) AS bytes
    FROM chapters WHERE book_id=?`).get(bookId);
  return {
    local: Boolean(book.local),
    total: row.total || 0,
    cached: row.cached || 0,
    bytes: row.bytes || 0,
  };
}

app.get('/api/books/:id/cache/status', (req, res) => {
  // 缓存占用是即时状态，不能被浏览器/反代缓存，否则释放后仍显示旧数字
  res.setHeader('Cache-Control', 'no-store');
  const stats = chapterCacheStats(req.params.id);
  if (!stats) return fail(res, '书籍不存在', 404);
  ok(res, stats);
});

// 释放本书已抓取的章节正文：只清 edited=0 的缓存，用户手改内容一条不动。
// 本地书正文就是书库原文，清掉会毁掉阅读，直接拒绝。
app.post('/api/books/:id/cache/clear', (req, res) => {
  const book = db.prepare('SELECT local FROM books WHERE id=?').get(req.params.id);
  if (!book) return fail(res, '书籍不存在', 404);
  if (book.local) return fail(res, '本地书正文来自书库 TXT，不能清理');
  const info = db.prepare("UPDATE chapters SET content='', fetched_at=NULL WHERE book_id=? AND edited=0 AND content IS NOT NULL AND content<>''")
    .run(req.params.id);
  ok(res, { cleared: info.changes });
});

// 全局清理：只动非本地书、非编辑章节，适合一次性腾 NAS 空间
app.post('/api/cache/clear', (req, res) => {
  const info = db.prepare(`UPDATE chapters SET content='', fetched_at=NULL
    WHERE edited=0 AND content IS NOT NULL AND content<>''
      AND book_id IN (SELECT id FROM books WHERE local=0)`).run();
  ok(res, { cleared: info.changes });
});

app.post('/api/books/reclassify', (_, res) => {
  const rows = db.prepare('SELECT id,name,kind,intro,dur_chapter_index,total_chapters,read_status FROM books').all();
  const flag = db.prepare("SELECT value FROM settings WHERE key='status_initialized'").get();
  const initialize = !flag || flag.value !== '1';
  const upd = db.prepare('UPDATE books SET kind=?,read_status=?,updated_at=unixepoch() WHERE id=?');
  db.transaction(() => {
    for (const b of rows) {
      const kind = normalizeCategory(b.name, b.kind, b.intro);
      const status = initialize ? statusFromProgress(b.dur_chapter_index, b.total_chapters) : (b.read_status || '未读');
      upd.run(kind, status, b.id);
    }
    if (initialize) db.prepare("INSERT INTO settings(key,value) VALUES('status_initialized','1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
  })();
  ok(res, { count: rows.length, initialized: initialize });
});

// 目录末尾出现这些词就按下架处理：书常常完结了，书源状态还挂着「连载中」
const FINISH_STRONG = /大结局|全书完|全书终|全文完|全文终|本书完|正文完|完本感言|完本公告|完结感言|完结公告|完结篇|最终章|终章|尾声|后记|已完结/;
const FINISH_WEAK = /番外|外传/;
// 作者完本后会在旧书目录尾部刷新书广告；本章标题带（终）/（完）也基本是收尾
const FINISH_PROMO = /新书|新作|新坑/;
const FINISH_END = /[（(【\[]\s*(终|完)\s*[）)】\]]\s*$/;

/**
 * 判定完本/追更。只看目录末尾 14 章，避免书中间卷末的番外误伤。
 * 优先级：末尾强信号（完本感言/大结局…）> 末尾 3 章的新书广告或（终）章名 >
 *        书源明示状态 > 末尾多章番外 > 已读到最后几章。
 * 强信号优先于书源，是因为「书源说连载中、目录里却早有完本感言」是常见错判，
 * 而最新章节往往被作者的新书推广、番外、公告顶掉，只看最新章节名会漏。
 */
function judgeBookStatus(book, detected, titles = [], latest = '') {
  const dbTail = db.prepare('SELECT title FROM chapters WHERE book_id=? ORDER BY seq DESC LIMIT 14').all(book.id).map(r => r.title);
  const tail = (titles.length ? titles.slice(-14) : dbTail).map(t => String(t || ''));
  if (tail.some(t => FINISH_STRONG.test(t)) || FINISH_STRONG.test(String(latest || ''))) return '完本';
  const veryTail = tail.slice(-3);
  if (veryTail.some(t => FINISH_PROMO.test(t) || FINISH_END.test(t))) return '完本';
  if (detected) return detected;
  if (tail.filter(t => FINISH_WEAK.test(t)).length >= 2) return '完本';
  const total = Number(book.total_chapters) || 0;
  const readTo = Number(book.dur_chapter_index) || 0;
  if (book.read_status === '已读' && total > 0 && readTo >= total - 10) return '完本';
  return '';
}

// 追更检查：只查追更中的在线书，有新章节就点亮「已更新」；书源明确完结则自动改完本
async function checkSerialUpdates(force = false) {
  const stale = force ? '' : 'AND last_status_check < unixepoch() - 21600';
  const rows = db.prepare(`SELECT * FROM books
    WHERE in_shelf=1 AND local=0 AND book_status='追更' AND source_id IS NOT NULL ${stale}
    ORDER BY last_status_check ASC LIMIT 12`).all();
  // 状态还没被书源判定过的书也顺带校一次，逐步纠正默认成「完本」的错判
  const unknown = db.prepare(`SELECT * FROM books
    WHERE in_shelf=1 AND local=0 AND source_id IS NOT NULL AND status_auto=0 ${stale}
    ORDER BY last_status_check ASC LIMIT 12`).all();
  let checked = 0, updated = 0;
  const queue = [...rows.map(b => ({ book: b, statusOnly: false })), ...unknown.map(b => ({ book: b, statusOnly: true }))];
  const worker = async () => {
    while (queue.length) {
      const item = queue.shift();
      const book = item.book;
      const source = db.prepare('SELECT * FROM sources WHERE id=?').get(book.source_id);
      if (!source?.raw) continue;
      let detail = {}, chapters = [];
      try {
        const r = await fetchBookDetail(source, book.book_url, '', 8000);
        detail = r.detail || {}; chapters = r.chapters || [];
      } catch {}
      checked++;
      const detected = normalizeBookStatus(detail.bookStatus);
      const newLatest = String(detail.latestChapter || '').replace(/\s+/g, ' ').slice(0, 60);
      const fields = ['last_status_check=unixepoch()'];
      const vals = [];
      if (!item.statusOnly) {
        const oldCount = Number(book.total_chapters) || 0;
        const newCount = chapters.length;
        if (newCount > oldCount) {
          fields.push('total_chapters=?'); vals.push(newCount);
          if (newLatest) { fields.push('latest_chapter=?'); vals.push(newLatest); }
          fields.push('has_update=1');
          updated++;
        } else if (newCount > 0 && !oldCount) {
          fields.push('total_chapters=?'); vals.push(newCount);
        }
      }
      const verdict = judgeBookStatus(book, detected, chapters.map(c => c.title), newLatest || book.latest_chapter);
      if (verdict && book.status_auto !== 2 && !editedSet(book).has('book_status')) {
        fields.push('book_status=?', 'status_auto=1'); vals.push(verdict);
        if (verdict === '完本') fields.push('has_update=0');
      }
      db.prepare(`UPDATE books SET ${fields.join(',')} WHERE id=?`).run(...vals, book.id);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { checked, updated };
}

app.post('/api/books/check-updates', async (req, res) => {
  try { ok(res, await checkSerialUpdates(!!req.body?.force)); }
  catch (e) { fail(res, e.message); }
});

// Service Worker 必须同源、正确 MIME 且不被长缓存；放在静态目录之前显式声明
app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Service-Worker-Allowed', '/');
  res.type('application/javascript');
  res.sendFile(path.join(config.webDir, 'sw.js'));
});

// 静态前端
app.use(express.static(config.webDir, { index: 'index.html' }));
app.get('*', (req, res) => res.sendFile(path.join(config.webDir, 'index.html')));

// 全局错误处理
app.use((err, req, res, next) => {
  console.error(err);
  if (!res.headersSent) res.status(500).json({ ok: false, error: err.message });
});

app.listen(config.port, config.host, () => {
  console.log(`InkReader 运行于 http://${config.host}:${config.port}`);
  console.log(`数据目录: ${config.dataDir}`);
  // 启动时兜底清理孤儿封面：删书/换封面的主 GC 之外，把历史遗留的失效图一次性收敛
  const n = gcOrphanCovers();
  if (n) console.log(`启动清理：已回收 ${n} 个孤儿封面`);
});

// 低配 NAS 每 6 小时检查一次追更书；前端打开书架也会触发一次（服务端 6 小时节流）
setInterval(() => checkSerialUpdates().catch(() => {}), 6 * 3600 * 1000).unref();
// 启动 2 分钟后先补一轮：重启后不用干等 6 小时才校状态（跨重启的旧数据也顺手纠正）
setTimeout(() => checkSerialUpdates().catch(() => {}), 2 * 60 * 1000).unref();
