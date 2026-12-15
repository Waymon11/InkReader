// 阅读态快照校验（纯函数，无 DOM 依赖，前端与 node 单测共用）。
// 来源：legado-server readerSnapshot.ts 的同名防御——JSON.parse 成功但结构损坏的
// 快照（chapters=[] 或元素缺字段）会让后续 chapters[idx].id 抛 TypeError、整屏崩溃；
// 且「快照被拒就清掉」的逻辑常因 reader 非空被跳过，坏快照会永久锁死。
// 墨阅的对应场景：chaptersCache 里恢复的章节数组、搜索结果的书对象。

// 章节数组可用：非空数组，且每个元素都是带合法 id、title 的普通对象。
// 只验首/中/尾不够——脏数据可能只坏在中间某一章，翻到那章才崩，所以全量 but 廉价校验。
export function isRestorableChapters(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  for (const c of value) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
    if (c.id == null || (typeof c.id !== 'number' && typeof c.id !== 'string')) return false;
    if (typeof c.id === 'number' && !Number.isFinite(c.id)) return false;
    if (typeof c.title !== 'string') return false;
  }
  return true;
}

// 与 legado-server isRestorableReaderSnapshot 对齐的整体快照校验：
// { book: { chapters, details } }。details 必须是普通对象（非 null、非数组）。
export function isRestorableSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const book = value.book;
  if (!book || typeof book !== 'object' || Array.isArray(book)) return false;
  const details = book.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return false;
  return isRestorableChapters(book.chapters);
}
