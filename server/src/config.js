import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const appDir = process.env.APP_DATA || path.join(os.homedir(), '.inkreader');
const dataDir = path.join(appDir, 'storage');
const bookDir = process.env.BOOK_DATA || path.join(dataDir, 'books');
// 用户已有的本地小说目录（空间3机械盘），用于完整导出与编辑回写
const localBookDir = process.env.LOCAL_BOOK_DIR || '/app/localbooks';
const coverDir = path.join(dataDir, 'covers');
const cacheDir = process.env.CACHE_DATA || path.join(dataDir, 'cache');
const logDir = process.env.LOG_DIR || path.join(dataDir, 'logs');

for (const dir of [dataDir, bookDir, coverDir, cacheDir, logDir, localBookDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

export const config = {
  port: Number(process.env.PORT || 8080),
  host: process.env.HOST || '0.0.0.0',
  appDir,
  dataDir,
  bookDir,
  localBookDir,
  coverDir,
  cacheDir,
  logDir,
  dbPath: path.join(dataDir, 'inkreader.db'),
  webDir: path.resolve(process.cwd(), 'web'),
  // 迁移源：旧 reader 数据目录（只读）
  legacyReaderDir: process.env.LEGACY_READER_DIR || '',
  fetchTimeout: Number(process.env.FETCH_TIMEOUT || 15000),
  // 搜索并发数：默认只搜已测可用源（约 80 个），12 并发十几秒可完成；低配可调至 4
  searchConcurrency: Math.max(1, Number(process.env.SEARCH_CONCURRENCY || 12)),
  maxSources: Number(process.env.MAX_SOURCES || 3000),
  uploadMaxMB: Number(process.env.UPLOAD_MAX_MB || 200),
  authEnabled: process.env.AUTH_ENABLED === '1',
  authToken: process.env.AUTH_TOKEN || '',
};
