// 阅读态快照三态校验的纯函数回归测试（前端 web/reader-snapshot.js，无 DOM 依赖）。
// 防的事故：JSON.parse 成功但结构损坏的快照让 chapters[idx].id 抛 TypeError、整屏崩溃。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRestorableChapters, isRestorableSnapshot } from '../../web/reader-snapshot.js';

const good = [
  { id: 1, title: '第1章', url: 'http://x/1' },
  { id: 2, title: '第2章', url: 'http://x/2' },
];

test('章节数组：正常目录 → 可用', () => {
  assert.equal(isRestorableChapters(good), true);
  assert.equal(isRestorableChapters([{ id: 'a', title: '楔子' }]), true);
});

test('章节数组：非数组 / 空数组 → 不可用（坏快照必须当没快照）', () => {
  assert.equal(isRestorableChapters(null), false);
  assert.equal(isRestorableChapters(undefined), false);
  assert.equal(isRestorableChapters({}), false);
  assert.equal(isRestorableChapters([]), false);
});

test('章节数组：元素缺 id / 缺 title / 元素为 null → 不可用', () => {
  assert.equal(isRestorableChapters([{ title: '第1章' }]), false);
  assert.equal(isRestorableChapters([{ id: 1 }]), false);
  assert.equal(isRestorableChapters([null]), false);
  assert.equal(isRestorableChapters([good[0], { title: '坏章' }]), false); // 坏在中间也要挡
});

test('章节数组：id 为 NaN / title 非字符串 → 不可用', () => {
  assert.equal(isRestorableChapters([{ id: NaN, title: '第1章' }]), false);
  assert.equal(isRestorableChapters([{ id: 1, title: 123 }]), false);
});

test('整体快照：legado 形状 {book:{chapters,details}} 正常 → 可用', () => {
  assert.equal(isRestorableSnapshot({ book: { chapters: good, details: { name: '书' } } }), true);
});

test('整体快照：details 为 null / 数组 / chapters 为空 → 不可用', () => {
  const base = { book: { chapters: good } };
  assert.equal(isRestorableSnapshot(null), false);
  assert.equal(isRestorableSnapshot({}), false);
  assert.equal(isRestorableSnapshot({ book: { chapters: good, details: null } }), false);
  assert.equal(isRestorableSnapshot({ book: { chapters: good, details: [] } }), false);
  assert.equal(isRestorableSnapshot({ book: { chapters: [], details: {} } }), false);
  assert.equal(isRestorableSnapshot({ book: { details: {} } }), false);
  assert.equal(isRestorableSnapshot({ ...base, book: [] }), false);
});
