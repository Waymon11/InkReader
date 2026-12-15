// 简介展示层智能断行：遇到句尾标点就换行；右引号跟标点时引号留本行。
// 纯函数、不改数据，前端详情页只读展示 + node 单测共用。
export function formatIntroBreaks(text) {
  const s = String(text ?? '').replace(/\r\n?/g, '\n');
  return s.split('\n').map(line => {
    const chars = Array.from(line);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i], next = chars[i + 1] || '';
      out += c;
      // 连续省略号只在末位断一次
      if (c === '…' && next === '…') continue;
      if (/[。！？…]/.test(c)) {
        // 句尾标点后紧跟右引号：引号留本行（下一步到右引号时再断）
        if (/[”』"]/.test(next)) continue;
        if (next) out += '\n';
      } else if (/[”』"]/.test(c) && /[\u4e00-\u9fa5]/.test(next) && /[。！？…”』"]/.test(chars[i - 1] || '')) {
        // 完整引语结束转叙述才断行：右引号前必须是句尾标点/右引号。
        // 句中特指引号（如“水鬼”吗？/一名“水鬼”之后）右引号前是普通汉字，不断行。
        out += '\n';
      } else if (/[：:]/.test(c) && /[“"]/.test(next)) {
        // 冒号引出对白：断行
        out += '\n';
      }
    }
    return out.replace(/\n[ \t]+/g, '\n');
  }).join('\n');
}
