import Database from 'better-sqlite3';
import { config } from './config.js';

const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  grp TEXT DEFAULT '',
  type INTEGER DEFAULT 0,
  enabled INTEGER DEFAULT 1,
  weight INTEGER DEFAULT 0,
  raw TEXT NOT NULL,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
  book_url TEXT NOT NULL,
  origin TEXT DEFAULT '',
  origin_name TEXT DEFAULT '',
  name TEXT NOT NULL,
  author TEXT DEFAULT '',
  kind TEXT DEFAULT '',
  intro TEXT DEFAULT '',
  cover_url TEXT DEFAULT '',
  cover_local TEXT DEFAULT '',
  word_count TEXT DEFAULT '',
  latest_chapter TEXT DEFAULT '',
  total_chapters INTEGER DEFAULT 0,
  dur_chapter_index INTEGER DEFAULT 0,
  dur_chapter_title TEXT DEFAULT '',
  dur_chapter_pos INTEGER DEFAULT 0,
  local INTEGER DEFAULT 0,
  in_shelf INTEGER DEFAULT 1,
  grp INTEGER DEFAULT 0,
  custom_tag TEXT DEFAULT '',
  custom_cover TEXT DEFAULT '',
  custom_intro TEXT DEFAULT '',
  book_status TEXT NOT NULL DEFAULT '完本',
  status_auto INTEGER DEFAULT 0,
  -- 站内手改过的字段名（逗号分隔）：自动流程一律不覆盖这些字段
  edited_fields TEXT DEFAULT '',
  has_update INTEGER DEFAULT 0,
  last_status_check INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch()),
  UNIQUE(source_id, book_url)
);
CREATE INDEX IF NOT EXISTS idx_books_shelf ON books(in_shelf, updated_at);

CREATE TABLE IF NOT EXISTS chapters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  title TEXT DEFAULT '',
  url TEXT DEFAULT '',
  content TEXT DEFAULT '',
  content_local TEXT,
  edited INTEGER DEFAULT 0,
  fetched_at INTEGER,
  updated_at INTEGER DEFAULT (unixepoch()),
  UNIQUE(book_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_chapters_book ON chapters(book_id, seq);

CREATE TABLE IF NOT EXISTS bookmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_seq INTEGER NOT NULL,
  title TEXT DEFAULT '',
  note TEXT DEFAULT '',
  pos INTEGER DEFAULT 0,
  quote TEXT DEFAULT '',
  created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS replace_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  pattern TEXT NOT NULL,
  replacement TEXT DEFAULT '',
  enabled INTEGER DEFAULT 1,
  scope TEXT DEFAULT 'all',
  created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT DEFAULT ''
);
`);

// 兼容旧库：书源测速字段（测活/批量清理用）
const sourceCols = db.prepare('PRAGMA table_info(sources)').all().map(c => c.name);
if (!sourceCols.includes('last_ok')) db.exec('ALTER TABLE sources ADD COLUMN last_ok INTEGER DEFAULT -1');
if (!sourceCols.includes('last_ms')) db.exec('ALTER TABLE sources ADD COLUMN last_ms INTEGER DEFAULT 0');
if (!sourceCols.includes('last_test_at')) db.exec('ALTER TABLE sources ADD COLUMN last_test_at INTEGER DEFAULT 0');

// 兼容旧库：书签位置（pos 为章内比例 0-1000，quote 为收藏时的原文片段）
const bookmarkCols = db.prepare('PRAGMA table_info(bookmarks)').all().map(c => c.name);
if (!bookmarkCols.includes('pos')) db.exec('ALTER TABLE bookmarks ADD COLUMN pos INTEGER DEFAULT 0');
if (!bookmarkCols.includes('quote')) db.exec("ALTER TABLE bookmarks ADD COLUMN quote TEXT DEFAULT ''");

// 兼容旧库：阅读状态（未读/在读/已读）
const bookCols = db.prepare('PRAGMA table_info(books)').all().map(c => c.name);
if (!bookCols.includes('read_status')) db.exec("ALTER TABLE books ADD COLUMN read_status TEXT NOT NULL DEFAULT '未读'");
if (!bookCols.includes('saved_path')) db.exec("ALTER TABLE books ADD COLUMN saved_path TEXT DEFAULT ''");
if (!bookCols.includes('preview_session')) db.exec("ALTER TABLE books ADD COLUMN preview_session TEXT DEFAULT ''");
// 书籍状态：完本/追更；status_auto 0=默认 1=书源自动判定 2=人工修改
const hadBookStatus = bookCols.includes('book_status');
if (!hadBookStatus) db.exec("ALTER TABLE books ADD COLUMN book_status TEXT NOT NULL DEFAULT '完本'");
if (!bookCols.includes('status_auto')) db.exec('ALTER TABLE books ADD COLUMN status_auto INTEGER DEFAULT 0');
if (!bookCols.includes('has_update')) db.exec('ALTER TABLE books ADD COLUMN has_update INTEGER DEFAULT 0');
if (!bookCols.includes('last_status_check')) db.exec('ALTER TABLE books ADD COLUMN last_status_check INTEGER DEFAULT 0');
if (!bookCols.includes('edited_fields')) db.exec("ALTER TABLE books ADD COLUMN edited_fields TEXT DEFAULT ''");
// 章内位置跨设备同步：记录最后一次进度写入的客户端时间戳（毫秒），用于和本机账本比新旧
if (!bookCols.includes('progress_at')) db.exec('ALTER TABLE books ADD COLUMN progress_at INTEGER DEFAULT 0');
if (!hadBookStatus) {
  // 兼容旧后端期间暂存在 custom_tag 里的书籍状态，迁移后清掉前缀标记
  const legacyStatus = db.prepare("SELECT id,custom_tag FROM books WHERE custom_tag LIKE 'book_status:%'").all();
  if (legacyStatus.length) {
    const upd = db.prepare("UPDATE books SET book_status=?,status_auto=2,custom_tag='' WHERE id=?");
    db.transaction(() => legacyStatus.forEach(b => upd.run(String(b.custom_tag).slice(12) === '追更' ? '追更' : '完本', b.id)))();
  }
}
// 试读是临时记录：退出未加入书架时删除；服务重启时清理上次遗留
db.prepare("DELETE FROM books WHERE in_shelf=0 AND preview_session<>''").run();

// 启动时清洗旧数据里的 <br>、转义换行等简介残留（只动脏数据；站内手改过的字段保留原样）
function cleanStored(s) {
  let t = String(s ?? '');
  if (!t) return t;
  t = t.replace(/<br\s*\/?>/gi, '\n').replace(/\\+n/gi, '\n')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/[ \t\u3000]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return t;
}
const editedSet = (row) => new Set(String(row?.edited_fields || '').split(',').filter(Boolean));
const dirty = db.prepare("SELECT id,name,author,kind,intro,edited_fields FROM books WHERE intro LIKE '%<%' OR intro LIKE '%\\n%' OR name LIKE '%<%' OR kind LIKE '%<%'").all();
if (dirty.length) {
  const upd = db.prepare('UPDATE books SET name=?,author=?,kind=?,intro=? WHERE id=?');
  db.transaction(() => dirty.forEach(b => {
    const keep = editedSet(b);
    upd.run(
      keep.has('name') ? b.name : cleanStored(b.name),
      keep.has('author') ? b.author : cleanStored(b.author),
      keep.has('kind') ? b.kind : cleanStored(b.kind),
      keep.has('intro') ? b.intro : cleanStored(b.intro),
      b.id,
    );
  })());
}

// 兜底护栏：自动流程（重导入/换源/补全/清洗）不得把已有的元信息写成空值。
// 2026-12-09 线上发生过一次——114《让你高考御兽…》整本本地导入后被某次写入清成
// author/kind/cover_url/cover_local/word_count/latest_chapter/total_chapters 全空，
// 连 edited_fields 保护标记都被抹掉（封面文件也被 GC）。此后只要旧值非空、新值为空，就保留旧值。
// intro 不在此列：clean-intros 清理垃圾简介是正常操作。SQLite 默认 recursive_triggers=OFF，
// 触发器内部这条 UPDATE 不会再次触发自己。
db.exec(`CREATE TRIGGER IF NOT EXISTS books_keep_meta AFTER UPDATE OF
    author,kind,cover_url,cover_local,word_count,latest_chapter,edited_fields ON books
  WHEN (trim(coalesce(OLD.author,''))<>'' AND trim(coalesce(NEW.author,''))='')
    OR (trim(coalesce(OLD.kind,''))<>'' AND trim(coalesce(NEW.kind,''))='')
    OR (coalesce(OLD.cover_url,'')<>'' AND coalesce(NEW.cover_url,'')='')
    OR (coalesce(OLD.cover_local,'')<>'' AND coalesce(NEW.cover_local,'')='')
    OR (coalesce(OLD.word_count,'')<>'' AND coalesce(NEW.word_count,'')='')
    OR (coalesce(OLD.latest_chapter,'')<>'' AND coalesce(NEW.latest_chapter,'')='')
    OR (coalesce(OLD.edited_fields,'')<>'' AND coalesce(NEW.edited_fields,'')='')
  BEGIN
    UPDATE books SET
      author = CASE WHEN trim(coalesce(NEW.author,''))='' THEN OLD.author ELSE NEW.author END,
      kind = CASE WHEN trim(coalesce(NEW.kind,''))='' THEN OLD.kind ELSE NEW.kind END,
      cover_url = CASE WHEN coalesce(NEW.cover_url,'')='' THEN OLD.cover_url ELSE NEW.cover_url END,
      cover_local = CASE WHEN coalesce(NEW.cover_local,'')='' THEN OLD.cover_local ELSE NEW.cover_local END,
      word_count = CASE WHEN coalesce(NEW.word_count,'')='' THEN OLD.word_count ELSE NEW.word_count END,
      latest_chapter = CASE WHEN coalesce(NEW.latest_chapter,'')='' THEN OLD.latest_chapter ELSE NEW.latest_chapter END,
      edited_fields = CASE WHEN coalesce(NEW.edited_fields,'')='' THEN OLD.edited_fields ELSE NEW.edited_fields END
    WHERE id = NEW.id AND EXISTS (SELECT 1 FROM books WHERE id = NEW.id);
  END`);

// 本地书是整本导入的完整 TXT，天然就是完本：被书源规则误判成「追更」的纠正回来（人工改过的不动）
db.prepare(`UPDATE books SET book_status='完本', status_auto=0
  WHERE local=1 AND book_status='追更' AND status_auto<>2
    AND instr(','||coalesce(edited_fields,'')||',',',book_status,')=0`).run();

// 正文读取：编辑覆盖优先，未编辑则用缓存正文
export const getEffectiveContent = (row) => (row?.edited && row.content_local !== null ? row.content_local : row?.content) || '';

export default db;
