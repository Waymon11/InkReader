/**
 * 站内备份导出：把数据库做 VACUUM INTO 一致性快照，连同封面打成 tar.gz。
 * 只导出不恢复，零新增依赖；tar 用最小 ustar 实现，覆盖普通文件即可。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import db from './db.js';
import { config } from './config.js';

const COVER_RE = /^[a-f0-9]{24}\.(?:jpg|png|webp)$/i;

function octal(n, len) {
  return String(Math.floor(n).toString(8)).padStart(len - 1, '0').slice(-(len - 1)) + '\0';
}

/** 生成一个 512 字节 ustar 文件头 */
export function tarHeader(name, size, mtime = Date.now()) {
  const h = Buffer.alloc(512, 0);
  h.write(name.slice(0, 100), 0, 100, 'utf8');
  h.write('0000644\0', 100, 8);
  h.write('0000000\0', 108, 8);
  h.write('0000000\0', 116, 8);
  h.write(octal(size, 12), 124, 12);
  h.write(octal(mtime / 1000, 12), 136, 12);
  h.fill(0x20, 148, 156); // 校验和先填空格
  h.write('0', 156, 1);
  h.write('ustar\0', 257, 6);
  h.write('00', 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

/** 把 [{name, data}] 打成 tar.gz */
export function packTarGz(files) {
  const parts = [];
  for (const f of files) {
    parts.push(tarHeader(f.name, f.data.length));
    parts.push(f.data);
    const pad = (512 - (f.data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024)); // tar 结尾两个零块
  return zlib.gzipSync(Buffer.concat(parts), { level: 6 });
}

/** 生成备份包，返回 { filename, buffer } */
export function createBackup() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const tmp = path.join(config.cacheDir, `backup-${stamp}-${process.pid}.db`);
  let dbBuf;
  try {
    // VACUUM INTO 在 WAL 模式下也能拿到一致性快照，且顺带压缩空洞页
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    dbBuf = fs.readFileSync(tmp);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }

  const files = [{ name: 'inkreader.db', data: dbBuf }];
  let coverCount = 0;
  try {
    for (const name of fs.readdirSync(config.coverDir)) {
      if (!COVER_RE.test(name)) continue;
      files.push({ name: `covers/${name}`, data: fs.readFileSync(path.join(config.coverDir, name)) });
      coverCount++;
    }
  } catch {}

  const books = db.prepare('SELECT COUNT(*) n FROM books').get().n;
  const chapters = db.prepare('SELECT COUNT(*) n FROM chapters').get().n;
  const edited = db.prepare('SELECT COUNT(*) n FROM chapters WHERE edited=1').get().n;
  const info = [
    '墨阅 InkReader 备份',
    `导出时间：${new Date().toLocaleString('zh-CN')}`,
    `书籍：${books} 本`,
    `章节：${chapters} 章（其中手改 ${edited} 章）`,
    `封面：${coverCount} 张`,
    '',
    'inkreader.db 是数据库快照，包含书架、元信息、阅读进度、书签和全部正文（含手改）。',
    'covers/ 是本地封面图片。',
    '',
    '恢复方式：停掉容器，把 inkreader.db 放回 data/storage/，封面放回 data/storage/covers/，再启动。',
    '',
  ].join('\n');
  files.push({ name: 'BACKUP-INFO.txt', data: Buffer.from(info, 'utf8') });

  return { filename: `inkreader-backup-${stamp}.tar.gz`, buffer: packTarGz(files) };
}
