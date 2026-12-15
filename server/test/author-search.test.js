// 按作者搜书纯函数回归测试（web/author-search.js，前后端共用）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normText, namesByAuthor, authorResultRank } from '../../web/author-search.js';

const shelf = [
  { name: '无限神座', author: '白衣学士' },
  { name: '警报！真龙出狱！', author: '红透半边天' },
  { name: '诡秘之主', author: '爱潜水的乌贼' },
  { name: '一世之尊', author: '爱潜水的乌贼' },
];

test('归一化：去标点空白、转小写', () => {
  assert.equal(normText('警 报！真龙出狱！'), normText('警报真龙出狱'));
});

test('作者→书名：精确匹配，一名一书', () => {
  assert.deepEqual(namesByAuthor(shelf, '白衣学士'), ['无限神座']);
});

test('作者→书名：一名多书全取，且不串到别人', () => {
  const names = namesByAuthor(shelf, '爱潜水的乌贼');
  assert.deepEqual(names, ['诡秘之主', '一世之尊']);
  assert.deepEqual(namesByAuthor(shelf, '红透'), []); // 模糊不命中，避免翻译错书
});

test('作者→书名：限量', () => {
  assert.equal(namesByAuthor(shelf, '爱潜水的乌贼', 1).length, 1);
});

test('命中等级：书名在映射集内 → 0（源不返回作者也算命中）', () => {
  const r = authorResultRank({ name: '无限神座', author: '' }, normText('白衣学士'), ['无限神座']);
  assert.equal(r, 0);
});

test('命中等级：作者完全一致 0 / 前缀 1 / 包含 2 / 无关 3', () => {
  const key = normText('红透半边天');
  assert.equal(authorResultRank({ name: 'X', author: '红透半边天' }, key, []), 0);
  assert.equal(authorResultRank({ name: 'X', author: '红透半边天著' }, key, []), 1);
  assert.equal(authorResultRank({ name: 'X', author: '作家红透半边天' }, key, []), 2);
  assert.equal(authorResultRank({ name: 'X', author: '完全无关' }, key, []), 3);
  assert.equal(authorResultRank({ name: 'X', author: '' }, key, []), 3);
});

test('两阶段实战：白衣学士→无限神座，源只给书名也能命中', () => {
  const names = namesByAuthor(shelf, '白衣学士');
  const key = normText('白衣学士');
  const srcBooks = [{ name: '无限神座', author: '' }, { name: '白衣夜行', author: '江湖第五' }];
  const pass = srcBooks.filter(b => authorResultRank(b, key, names) <= 2);
  assert.equal(pass.length, 1);
  assert.equal(pass[0].name, '无限神座');
});
