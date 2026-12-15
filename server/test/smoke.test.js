import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCtx, evalRule, evalList, evalField } from '../src/rule-engine.js';
import { parseTxt } from '../src/local-book.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HTML = `<html><body>
  <div class="item"><h3 class="title">测试小说</h3><span class="author">张三</span><a href="/book/1">详情</a></div>
  <div class="item"><h3 class="title">另一本</h3><span class="author">李四</span><a href="/book/2">详情</a></div>
</body></html>`;

test('CSS 规则：取文本', () => {
  const ctx = makeCtx(HTML, 'http://example.com');
  assert.equal(evalRule('.title@text', ctx), '测试小说');
});

test('CSS 规则：相对 URL 补全', async () => {
  const { absoluteUrl } = await import('../src/rule-engine.js');
  assert.equal(absoluteUrl('/book/1', 'http://example.com'), 'http://example.com/book/1');
});

test('列表规则 + 字段提取', () => {
  const ctx = makeCtx(HTML, 'http://example.com');
  const list = evalList('.item', ctx);
  assert.equal(list.length, 2);
  assert.equal(evalField('.title@text', list[0], ctx), '测试小说');
  assert.equal(evalField('.author@text', list[1], ctx), '李四');
});

test('JSONPath 规则', () => {
  const json = { data: { list: [{ name: 'A' }, { name: 'B' }] } };
  const ctx = makeCtx('', 'http://example.com', '', json);
  assert.equal(evalRule('$.data.list[0].name', ctx), 'A');
});

test('多规则 || 回退', () => {
  const ctx = makeCtx(HTML, 'http://example.com');
  assert.equal(evalRule('.notexist@text||.title@text', ctx), '测试小说');
});

test('##正则替换##源规则', () => {
  const ctx = makeCtx('<div class="title">【测试】小说</div>', 'http://x.com');
  assert.equal(evalRule('##【|】####.title@text', ctx), '测试小说');
});

test('TXT 分章解析', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ink-'));
  const file = path.join(dir, '《测试小说》作者：某某.txt');
  fs.writeFileSync(file, '第一章 开始\n正文内容A\n第二章 继续\n正文内容B\n', 'utf8');
  const r = await parseTxt(file);
  assert.ok(r.chapters.length >= 2);
  assert.ok(r.name.includes('测试小说'));
  fs.rmSync(dir, { recursive: true, force: true });
});
