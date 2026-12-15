// 搜索结果合并（纯函数，无 DOM 依赖，前端与 node 单测共用）。
// 同一本书常被多个书源返回，且各源元数据互补：A 有作者无封面、B 有封面无作者。
// 这里按「书名相同 + 作者兼容」判定同一本，把缺失字段从其它源补进主条目。

export const normName = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();

// 作者兼容：相同，或一方为空（空作者视为未提供信息，可互补）。
// 两边都有作者且不同 => 不同书，不合并（避免把《XXX》的不同作品错误归一）。
export function sameBookGroup(a, b) {
  if (normName(a.name) !== normName(b.name)) return false;
  const aa = normName(a.author), ab = normName(b.author);
  return aa === ab || !aa || !ab;
}

// 字段来源：封面可能来自另一个源，必须记住它的 sourceId，防盗链请求才能取到图。
// 试读/加书的 bookUrl、sourceId 始终保留主条目（先到、通常更快的源），不被覆盖。
const FILL_FIELDS = ['author', 'kind', 'intro', 'coverUrl', 'latestChapter', 'wordCount'];

export function mergeSearchBook(primary, incoming, incomingSourceId) {
  let changed = false;
  for (const k of FILL_FIELDS) {
    if (!primary[k] && incoming[k]) {
      primary[k] = incoming[k];
      changed = true;
      // 封面换源：连同它的 sourceId 一起记下，供 remoteCover 走对应的防盗链
      if (k === 'coverUrl') primary.coverSourceId = incomingSourceId || incoming.sourceId;
    }
  }
  return changed;
}
