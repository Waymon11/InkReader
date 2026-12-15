// 从旧 reader 的只读缓存恢复书籍目录/正文。
// 迁移时只搬了元数据，53 本书的 chapters 表为空；旧 reader 缓存里保留了完整目录与本地 TXT 的章节偏移。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import iconv from 'iconv-lite';
import db from './db.js';
import { config } from './config.js';
import { fetchBookDetail } from './crawler.js';
import { parseLocalBook } from './local-book.js';

const norm = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();

function decodeText(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return iconv.decode(buf, 'gb18030'); }
}

function findBookDir(name) {
  const root = path.join(config.legacyReaderDir || '', 'data', 'default');
  if (!config.legacyReaderDir || !fs.existsSync(root)) return '';
  const key = norm(name);
  const dirs = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  return dirs.find(d => norm(d.split('_')[0]) === key) || dirs.find(d => norm(d).startsWith(key)) || '';
}

function findTocFile(dir) {
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('bookSource') && !f.startsWith('bookGroup') && !f.startsWith('bookshelf'));
  if (!files.length) return '';
  files.sort((a, b) => fs.statSync(path.join(dir, b)).size - fs.statSync(path.join(dir, a)).size);
  return path.join(dir, files[0]);
}

function findLocalTxt(book) {
  let files = [];
  try { files = fs.readdirSync(config.localBookDir).filter(f => /\.txt$/i.test(f)); } catch {}
  const title = norm(book.name);
  const author = norm(book.author);
  return files.find(f => {
    const n = norm(f);
    return n.includes(title) && (!author || n.includes(author));
  }) || files.find(f => norm(f).includes(title)) || '';
}

function normalizeSourceUrl(u) {
  return String(u || '').trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
}

// 旧 reader 的书源列表：按 URL 或名称匹配当前书源库，给在线书重新绑定书源
function bindSource(dir, book) {
  const file = path.join(dir, 'bookSource.json');
  if (!fs.existsSync(file)) return null;
  let entries = [];
  try { entries = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  for (const e of entries) {
    if (!e.origin || e.origin === 'loc_book') continue;
    const urlKey = normalizeSourceUrl(e.origin);
    const nameKey = String(e.originName || '').trim();
    let src = db.prepare('SELECT * FROM sources WHERE lower(trim(url))=?').get(urlKey);
    if (!src && nameKey) src = db.prepare('SELECT * FROM sources WHERE lower(trim(name))=lower(?)').get(nameKey);
    if (!src && urlKey) src = db.prepare('SELECT * FROM sources WHERE lower(trim(url)) LIKE ?').get(`%${urlKey.split('://').pop()}%`);
    if (src?.raw) return { source: src, bookUrl: e.bookUrl || book.book_url };
  }
  return null;
}

function saveChapters(bookId, chapters) {
  const ins = db.prepare('INSERT OR IGNORE INTO chapters(book_id,seq,title,url,content,fetched_at) VALUES(?,?,?,?,?,unixepoch())');
  db.transaction(() => chapters.forEach((c, i) => ins.run(bookId, i, c.title, c.url || '', c.content || '')))();
  db.prepare('UPDATE books SET total_chapters=?,updated_at=unixepoch() WHERE id=?').run(chapters.length, bookId);
}

/** 恢复单本书；返回 { kind, count, source, file } */
export async function restoreBook(bookId) {
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(bookId);
  if (!book) throw new Error('书籍不存在');
  const existing = db.prepare('SELECT count(*) AS n FROM chapters WHERE book_id=?').get(bookId).n;
  if (existing) return { kind: 'skip', count: existing };

  const dirName = findBookDir(book.name);
  const dir = dirName ? path.join(config.legacyReaderDir, 'data', 'default', dirName) : '';
  const tocFile = dir ? findTocFile(dir) : '';
  let toc = [];
  if (tocFile) {
    try { const parsed = JSON.parse(fs.readFileSync(tocFile, 'utf8')); if (Array.isArray(parsed)) toc = parsed; } catch {}
  }

  // 本地 TXT：旧缓存的 start/end 是解码后文本的字符区间，直接切正文，速度最快且不依赖书源
  const isLocal = book.origin === 'loc_book' || (toc[0] && String(toc[0].bookUrl || '').startsWith('storage/'));
  if (isLocal) {
    const file = findLocalTxt(book);
    if (!file) return { kind: 'local-missing', count: 0 };
    const full = path.join(config.localBookDir, file);
    let chapters = [];
    if (toc.length) {
      const text = decodeText(fs.readFileSync(full));
      chapters = toc.filter(c => !c.isVolume && Number.isFinite(c.start) && Number.isFinite(c.end))
        .map(c => ({ title: c.title || '', url: '', content: text.slice(c.start, c.end).trim() }))
        .filter(c => c.title);
    }
    // 旧 reader 没留目录缓存时，直接按本地 TXT 智能分章
    if (!chapters.length) {
      try {
        const parsed = await parseLocalBook(full, '', '.txt', file);
        chapters = (parsed.chapters || []).map(c => ({ title: c.title || '', url: '', content: c.content || '' }));
      } catch {}
    }
    if (!chapters.length) return { kind: 'none', count: 0 };
    const hash = crypto.randomBytes(10).toString('hex');
    const internal = path.join(config.bookDir, hash);
    fs.mkdirSync(internal, { recursive: true });
    try { fs.copyFileSync(full, path.join(internal, 'book.txt')); } catch {}
    db.prepare(`UPDATE books SET local=1,source_id=NULL,origin='local',origin_name='本地书籍',
      book_url=?,saved_path=?,total_chapters=?,updated_at=unixepoch() WHERE id=?`)
      .run(`local://${hash}`, full, chapters.length, bookId);
    saveChapters(bookId, chapters);
    return { kind: 'local', count: chapters.length, file };
  }

  // 在线书：先重新绑定旧书源，用当前规则引擎抓目录；失败则退回旧缓存的标题
  const bound = bindSource(dir, book);
  if (bound?.source) {
    try {
      const r = await fetchBookDetail(bound.source, bound.bookUrl, '', 8000);
      if (r.chapters?.length) {
        db.prepare(`UPDATE books SET source_id=?,origin=?,origin_name=?,book_url=?,updated_at=unixepoch() WHERE id=?`)
          .run(bound.source.id, bound.source.url, bound.source.name, bound.bookUrl, bookId);
        saveChapters(bookId, r.chapters);
        return { kind: 'online', count: r.chapters.length, source: bound.source.name };
      }
    } catch {}
  }
  const chapters = toc.filter(c => !c.isVolume).map(c => {
    let url = String(c.url || '');
    if (url && !/^https?:\/\//i.test(url)) {
      const base = c.baseUrl || c.bookUrl || '';
      try { url = new URL(url, base).href; } catch { url = base ? base + url : url; }
    }
    return { title: c.title || '', url, content: '' };
  }).filter(c => c.title);
  if (!chapters.length) return { kind: 'none', count: 0 };
  if (bound?.source) {
    db.prepare('UPDATE books SET source_id=?,origin=?,origin_name=?,book_url=?,updated_at=unixepoch() WHERE id=?')
      .run(bound.source.id, bound.source.url, bound.source.name, bound.bookUrl, bookId);
  }
  saveChapters(bookId, chapters);
  return { kind: 'titles', count: chapters.length, source: bound?.source?.name || '' };
}
