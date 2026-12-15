import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatIntroBreaks } from '../../web/intro-format.js';

test('用户举例：多段神兽引语 + 对白，断成 8 行且逐字不变', () => {
  const input = '“烛龙，食之开浑沌、照九阴、掌昼夜、更替四时、呼风唤雨。“相柳，食之蚀大地、吞山岳、毒百世、九头各行。“肥遗，食之克虫豸、御精神、百病不入。“蜮虫，食之擅伏擅藏、含沙射人。“……“这个世界的秘传《山海经》怎么和我上辈子看得不太一样？”丁松言默念之中，侧头望向旁边的人：“你是说，这些东西早已绝迹，只有先吃者根据身体变化开创的武功遗留下来，可以修炼？”';
  const expected = [
    '“烛龙，食之开浑沌、照九阴、掌昼夜、更替四时、呼风唤雨。',
    '“相柳，食之蚀大地、吞山岳、毒百世、九头各行。',
    '“肥遗，食之克虫豸、御精神、百病不入。',
    '“蜮虫，食之擅伏擅藏、含沙射人。',
    '“……',
    '“这个世界的秘传《山海经》怎么和我上辈子看得不太一样？”',
    '丁松言默念之中，侧头望向旁边的人：',
    '“你是说，这些东西早已绝迹，只有先吃者根据身体变化开创的武功遗留下来，可以修炼？”',
  ].join('\n');
  assert.equal(formatIntroBreaks(input), expected);
  // 断行不吞字：去掉换行后必须还原原文
  assert.equal(formatIntroBreaks(input).replace(/\n/g, ''), input);
});

test('普通叙述简介：只在句尾断行，读起来更清楚', () => {
  assert.equal(
    formatIntroBreaks('林泽穿越了。他发现系统。于是开始修炼。'),
    '林泽穿越了。\n他发现系统。\n于是开始修炼。'
  );
});

test('引号内标点不断行（避免把一整句对白拆碎）', () => {
  const s = '“什么叫我的宠兽不合法？”他说道。';
  assert.equal(formatIntroBreaks(s), '“什么叫我的宠兽不合法？”\n他说道。');
});

test('句中特指引号不断行（回归：你知道“水鬼”吗？被拆成两行）', () => {
  const s = '你知道“水鬼”吗？“水鬼”，就是专门在城市帮人捞取深水之物的人。成为一名“水鬼”之后，他却时常被人看不起。';
  const out = formatIntroBreaks(s);
  // “水鬼”是词不是完整对白，右引号后不得断行
  assert.ok(!out.includes('“水鬼”\n'), out);
  assert.ok(out.includes('你知道“水鬼”吗？'), out);
  assert.ok(out.includes('成为一名“水鬼”之后'), out);
  // 不吞字
  assert.equal(out.replace(/\n/g, ''), s);
});

test('已有换行保留，且不重复插入空行', () => {
  assert.equal(formatIntroBreaks('第一行。\n第二行。'), '第一行。\n第二行。');
});

test('空值与空白输入安全', () => {
  assert.equal(formatIntroBreaks(''), '');
  assert.equal(formatIntroBreaks(null), '');
  assert.equal(formatIntroBreaks(undefined), '');
});

test('英文冒号不误判为中文对白引出', () => {
  assert.equal(formatIntroBreaks('http://example.com 是网址。'), 'http://example.com 是网址。');
});
