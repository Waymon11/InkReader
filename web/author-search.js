// 按作者搜书的纯函数（无 DOM 依赖，前端与 node 单测共用）。
// 背景：书源 searchUrl 只接受书名关键词，把作者名塞进去只会命中「书名含该词」的书，
// 例如搜作者「白衣学士」，14 个源返回的全是书名带白衣/学士字样的书，根本没有《无限神座》。
// 本地书仓有权威的「作者→书名」映射，据此把作者名翻译成书名再搜（两阶段），
// 命中判定同时认可「作者字段匹配」和「书名在映射集内」，兼容不返回作者的源。

export const normText = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();

// 从本地书仓取该作者名下的书名（归一化后作者字段精确相等），去重、限量。
// 精确相等是关键：作者名常一名多书，模糊匹配会把别人的书混进来；一名多书时取全部（限量）。
export function namesByAuthor(books, author, limit = 5) {
  const key = normText(author);
  if (!key) return [];
  const out = [];
  const seen = new Set();
  for (const b of books || []) {
    if (normText(b && b.author) !== key) continue;
    const name = b && typeof b.name === 'string' ? b.name.trim() : '';
    if (!name) continue;
    const nk = normText(name);
    if (seen.has(nk)) continue;
    seen.add(nk);
    out.push(name);
    if (out.length >= limit) break;
  }
  return out;
}

// 按作者搜时的命中等级：0=书名在本地作者映射内 或 作者完全一致；1=作者前缀；2=作者包含；3=不命中。
// 书名命中给 0 是为了让 strict（只要 rank===0）也能显示两阶段搜到的书——这些书源常不返回作者字段。
export function authorResultRank(book, authorKey, names) {
  if (names && names.some(n => normText(n) === normText(book && book.name))) return 0;
  const a = normText(book && book.author);
  if (!authorKey) return 3;
  if (a === authorKey) return 0;
  if (a.startsWith(authorKey)) return 1;
  if (a.includes(authorKey)) return 2;
  return 3;
}
