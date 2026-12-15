// 不依赖数据库、不发网络请求的纯函数回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCategory, statusFromProgress } from '../src/categories.js';
import { normTitle } from '../src/cover-sites.js';
import { imageSize, looksLikeCover, looksLikeUsableImage } from '../src/image-meta.js';
import { normalizeCharset, detectCharset, shouldRetryError, isGarbageIntro } from '../src/crawler.js';
import iconv from 'iconv-lite';

test('分类：按书名精确归类', () => {
  assert.equal(normalizeCategory('我不是戏神'), '东方玄幻');
  assert.equal(normalizeCategory('绍宋'), '历史军事');
});

test('分类：未知书按都市题材兜底（不再有「其他类型」）', () => {
  assert.equal(normalizeCategory('一本没见过的书', '', ''), '都市校园');
});

test('分类：已有合法 kind 直接采用', () => {
  assert.equal(normalizeCategory('未知书', '悬疑灵异'), '悬疑灵异');
});

test('阅读状态：按进度判定', () => {
  assert.equal(statusFromProgress(0, 100), '未读');
  assert.equal(statusFromProgress(5, 100), '在读');
  assert.equal(statusFromProgress(99, 100), '已读');
});

test('书名归一化：去标点空白并转小写', () => {
  assert.equal(normTitle('《斗破苍穹》 第一部'), '斗破苍穹第一部');
});

// 造一个最小 PNG 头，宽高写在偏移 16/20；补足长度以通过体积检查。
function png(w, h) {
  const b = Buffer.alloc(3000);
  b[0] = 0x89; b[1] = 0x50; b[2] = 0x4e; b[3] = 0x47;
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}

test('图片头解析：PNG 宽高', () => {
  assert.deepEqual(imageSize(png(600, 800)), { w: 600, h: 800, type: 'png' });
});

test('封面判定：横幅拒绝、竖版封面接受', () => {
  assert.equal(looksLikeCover(png(1200, 300)).ok, false);
  assert.equal(looksLikeCover(png(600, 800)).ok, true);
});

test('手动封面：只挡极端横图', () => {
  assert.equal(looksLikeUsableImage(png(1200, 300)).ok, false);
  assert.equal(looksLikeUsableImage(png(600, 800)).ok, true);
});

// —— fetchText 编码探测与重试判定（借鉴 Z-Reader 三层探测，本地化）——
test('编码归一化：gbk/gb2312 归到 gb18030', () => {
  assert.equal(normalizeCharset('GBK'), 'gb18030');
  assert.equal(normalizeCharset('gb2312'), 'gb18030');
  assert.equal(normalizeCharset('"utf-8"'), 'utf-8');
});

const mkHeaders = (ct) => ({ get: (k) => (k.toLowerCase() === 'content-type' ? ct : null) });

test('编码探测：书源显式 charset 最高优先', () => {
  const buf = Buffer.from('<meta charset="gbk">中文', 'latin1');
  assert.equal(detectCharset(buf, mkHeaders('text/html; charset=utf-8'), 'gbk'), 'gb18030');
});

test('编码探测：header charset 次之', () => {
  const buf = Buffer.from('<meta charset="gbk">', 'latin1');
  assert.equal(detectCharset(buf, mkHeaders('text/html; charset=UTF-8'), ''), 'utf-8');
});

test('编码探测：无 header 时读 meta charset', () => {
  const buf = Buffer.from('<html><head><meta charset="gb2312"></head>', 'latin1');
  assert.equal(detectCharset(buf, mkHeaders(''), ''), 'gb18030');
});

test('编码探测：UTF-8 出现替换符兜底 gb18030；正常 UTF-8 不动', () => {
  // 用 gb18030 编码的中文，按 utf8 读会得到 U+FFFD
  const gbkBuf = iconv.encode('这是一段中文正文', 'gb18030');
  assert.equal(detectCharset(gbkBuf, mkHeaders(''), ''), 'gb18030');
  const utf8Buf = Buffer.from('这是一段中文正文', 'utf8');
  assert.equal(detectCharset(utf8Buf, mkHeaders(''), ''), 'utf-8');
});

test('重试判定：5xx/408/429/网络错误重试，4xx/超时不重试', () => {
  assert.equal(shouldRetryError(null, 500), true);
  assert.equal(shouldRetryError(null, 429), true);
  assert.equal(shouldRetryError(null, 408), true);
  assert.equal(shouldRetryError(null, 404), false);
  assert.equal(shouldRetryError(null, 403), false);
  assert.equal(shouldRetryError({ name: 'AbortError' }, null), false);
  const netErr = new Error('connect ECONNRESET');
  assert.equal(shouldRetryError(netErr, null), true);
});

test('简介清理：多段列举/对白不得被误判为乱码（事故回归）', () => {
  // 这类逐条列举简介换行多、每行短，旧逻辑按“>14行”判乱码把用户正常简介清空过
  const multiLine = Array.from({ length: 20 }, (_, i) => `“第${i}条，食之可开浑沌、照九阴、掌昼夜。”`).join('\n');
  assert.equal(isGarbageIntro(multiLine), false);
  const dialogue = '“烛龙，食之开浑沌。“相柳，食之蚀大地。“肥遗，食之克虫豸。“……';
  assert.equal(isGarbageIntro(dialogue), false);
  // 真乱码仍要能识别
  assert.equal(isGarbageIntro('window.location="http://xxx" function(){var a=1;}'), true);
  assert.equal(isGarbageIntro('{"title":"x","body":"y"}'), true);
  assert.equal(isGarbageIntro('设为首页 加入收藏 联系我们 最新网址'), true);
});
