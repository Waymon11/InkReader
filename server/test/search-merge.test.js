// 搜索结果跨源合并的纯函数回归测试（前端 web/search-merge.js，无 DOM 依赖）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normName, sameBookGroup, mergeSearchBook } from '../../web/search-merge.js';

test('书名归一：去标点空白、转小写', () => {
  assert.equal(normName('神宠供应商'), normName('神宠 供应商！'));
  assert.equal(normName('《斗破苍穹》'), '斗破苍穹');
});

test('同书判定：作者相同 → 同一本', () => {
  assert.equal(sameBookGroup(
    { name: '神宠供应商', author: '轻泉流响' },
    { name: '神宠供应商', author: '轻泉流响' }), true);
});

test('同书判定：一方作者为空 → 同一本（可互补）', () => {
  assert.equal(sameBookGroup(
    { name: '神宠供应商', author: '轻泉流响' },
    { name: '神宠供应商', author: '' }), true);
  assert.equal(sameBookGroup(
    { name: '神宠供应商', author: '' },
    { name: '神宠供应商', author: '轻泉流响' }), true);
});

test('同书判定：书名不同 → 不是同一本', () => {
  assert.equal(sameBookGroup(
    { name: '神宠供应商', author: '' },
    { name: '神宠供应商 第二部', author: '' }), false);
});

test('同书判定：两边作者都填且不同 → 不合并', () => {
  assert.equal(sameBookGroup(
    { name: '我的女友', author: '甲' },
    { name: '我的女友', author: '乙' }), false);
});

test('字段互补：有作者无封面 + 有封面无作者 → 合成一本且封面带来源源 id', () => {
  const primary = { name: '神宠供应商', author: '轻泉流响', coverUrl: '', intro: '海洋纪元…' };
  const incoming = { name: '神宠供应商', author: '', coverUrl: 'https://img.example/a.jpg', intro: '', sourceId: 7 };
  const changed = mergeSearchBook(primary, incoming, 7);
  assert.equal(changed, true);
  assert.equal(primary.author, '轻泉流响');
  assert.equal(primary.coverUrl, 'https://img.example/a.jpg');
  assert.equal(primary.coverSourceId, 7);
});

test('字段互补：不覆盖主条目已有字段，bookUrl/sourceId 不被换源', () => {
  const primary = { name: 'X', author: 'A', coverUrl: 'https://a/1.jpg', intro: 'i', bookUrl: 'https://a/b/1', sourceId: 3 };
  const incoming = { name: 'X', author: 'B', coverUrl: 'https://b/1.jpg', intro: 'j', bookUrl: 'https://b/b/1', sourceId: 9 };
  const changed = mergeSearchBook(primary, incoming, 9);
  assert.equal(changed, false);
  assert.equal(primary.author, 'A');
  assert.equal(primary.coverUrl, 'https://a/1.jpg');
  assert.equal(primary.intro, 'i');
  assert.equal(primary.bookUrl, 'https://a/b/1');
  assert.equal(primary.sourceId, 3);
});

test('字段互补：空作者被补上，简介/类型/字数从另一源补齐', () => {
  const primary = { name: 'Y', author: '', coverUrl: 'https://c/1.jpg' };
  const incoming = { name: 'Y', author: '作者', kind: '都市校园', intro: '简介', wordCount: '100万' };
  mergeSearchBook(primary, incoming, 12);
  assert.equal(primary.author, '作者');
  assert.equal(primary.kind, '都市校园');
  assert.equal(primary.intro, '简介');
  assert.equal(primary.wordCount, '100万');
});
