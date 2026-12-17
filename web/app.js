// 墨阅 - 零构建原生前端
import { sameBookGroup, mergeSearchBook } from './search-merge.js?v=79';
import { formatIntroBreaks } from './intro-format.js?v=79';
import { isRestorableChapters } from './reader-snapshot.js?v=79';
import { authorResultRank } from './author-search.js?v=79';
import { flipEnabled, setFlipMode, createFlipPager } from './pageflip.js?v=83';
const app = document.getElementById('app');

const CATEGORIES = [
  '东方玄幻', '仙侠修真', '都市校园', '历史军事', '科幻未来', '诸天无限',
  '武侠江湖', '网游竞技', '悬疑灵异', '西方奇幻', '都市异能', '萌宠御兽',
  '同人衍生',
];
const STATUSES = ['未读', '在读', '已读'];
const SERIAL_STATUSES = ['追更', '完本'];

const state = {
  theme: localStorage.getItem('ink-theme') || 'light',
  books: [], sources: [], kind: '', serial: '', readStatus: '', q: '',
  // 去掉「阅读进度」排序后，旧 localStorage 里若还留着 progress 就回退到 recent，避免下拉显示与实际排序不一致
  shelfSort: ['recent', 'added', 'name'].includes(localStorage.getItem('ink-shelf-sort'))
    ? localStorage.getItem('ink-shelf-sort') : 'recent',
  kindsExpanded: false, serialExpanded: false, statusExpanded: true, autoSwitch: false, editBookId: '',
};
// 试读中的临时书：离开阅读页时自动删除（点“加入书架”会先清空它）
let activePreview = null;
let updateCheckAt = 0;
// 阅读页内部换章时，不能再在旧章 DOM 上滚回顶部：否则会先看到旧章跳顶，再异步换成新章。
let lastRouteWasReader = false;
// 书架滚动位置：从书架点开一本书，读完返回时应该回到原来的位置，而不是又从第一本开始找。
// 只在「离开书架」的那一瞬间取一次值——用滚动监听会被路由里的 scrollTo(0,0) 覆盖成 0。
let shelfScrollY = 0;
let currentPage = 'shelf';
// 阅读页目录缓存：翻章频繁，目录在一本书里基本不变，缓存起来避免每次重拉重解析上百 KB。
// 任何会改目录的操作（刷新目录 / 换源 / 从原文件同步 / 删章）都调 invalidateChapters() 失效。
const chaptersCache = new Map();
function invalidateChapters(bookId) {
  if (bookId == null) chaptersCache.clear();
  else chaptersCache.delete(String(bookId));
}
// 阅读页渲染令牌：连点翻章会并行触发多个 viewReader，只有最后一次算数，
// 过期的一次在 await 后直接退出，避免旧响应覆盖新章（表现为点了没反应/连跳几章）。
let readerToken = 0;
// 点书签跳回收藏位置：一次性传递 {chapterId, ratio}，viewReader 读完即清。
// 不走进度账本，避免书签位置把「继续阅读」的进度覆盖掉。
let pendingBookmarkPos = null;
// 目录正序(1) / 倒序(-1)：跨书记住偏好
let tocOrder = Number(localStorage.getItem('ink-toc-order')) === -1 ? -1 : 1;

// 卷标题章：书源常把「第一卷：戏中人」单独列成一条目录项，但没有正文。
// 这种不该占一个阅读页——直接跳过，标题并到下一章正文顶部当小标题。
const VOLUME_RE = /^第\s*[一二三四五六七八九十百千零〇两\d]+\s*卷/;
function isVolumeHead(c) { return !!c && VOLUME_RE.test(String(c.title || '')); }
// 上一/下一章都按「能读的章」算，卷标题不参与翻页
function prevReadableIdx(list, from) {
  for (let i = from - 1; i >= 0; i--) if (!isVolumeHead(list[i])) return i;
  return -1;
}
function nextReadableIdx(list, from) {
  for (let i = from + 1; i < list.length; i++) if (!isVolumeHead(list[i])) return i;
  return -1;
}
// 全书百分比：pos 是第几章（从 1 起），一位小数
function bookPercent(pos, total) {
  if (!total || pos <= 0) return '';
  return (pos / total * 100).toFixed(1) + '%';
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { const j = await res.json(); msg = j.error || msg; } catch {}
    throw new Error(msg);
  }
  return (await res.json()).data;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 简介展示：每段首行统一缩进两个全角空格（中文排版习惯）。
// 只在展示层加，不改库里的原文（手改简介是权威）；原文自带缩进时先剥掉，避免出现四个空格。
function indentIntro(s) {
  return String(s ?? '').replace(/\r\n?/g, '\n').split('\n')
    .map(line => {
      const t = line.replace(/^[\s\u3000]+/, '');
      return t ? '\u3000\u3000' + t : '';
    }).join('\n');
}
// 正文规范化：TXT 换行方式五花八门（\r\n / \n / 空行分段 / 定宽硬换行），统一成「一段一行」
const SENT_END = /[。！？…”’"'』」）】》.!?~～]$/;
function cleanChapterDisplay(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n')
    .split('\n')
    .map(l => l.replace(/^[ \t\u3000]+|[ \t\u3000]+$/g, ''))
    .filter(l => l.length);
  if (lines.length < 3) return lines.join('\n');
  // 判断是不是「定宽硬换行」的 TXT：多数行都不是句子结尾，就说明段落被硬拆了
  const cut = lines.filter(l => !SENT_END.test(l)).length;
  if (cut / lines.length <= 0.5) return lines.join('\n');
  const paras = [];
  for (const l of lines) {
    const prev = paras[paras.length - 1];
    const prevOpen = prev && !SENT_END.test(prev);
    const newPara = /^[“「『（(]/.test(l);   // 对话/括号开头视为新段，别把两句对白粘一起
    if (prevOpen && !newPara) paras[paras.length - 1] = prev + l;
    else paras.push(l);
  }
  return paras.join('\n');
}
function displayChapter(chapter) {
  const raw = (!chapter.edited && chapter.original) ? chapter.original : chapter.content;
  return cleanChapterDisplay(raw);
}
// 一行一段渲染成 <p>，缩进和段距由样式统一，避免不同书行距看着不一样
function renderBody(text) {
  const t = cleanChapterDisplay(text);
  if (!t) return '<p class="empty-hint">（暂无正文，点「编辑」可直接撰写）</p>';
  return t.split('\n').map(l => `<p>${esc(l)}</p>`).join('');
}
// 兼容尚未重启的旧后端：书籍状态先暂存在 custom_tag，重启迁移后自动转正
function bookStatusOf(book) {
  if (book?.book_status) return book.book_status;
  const tag = String(book?.custom_tag || '');
  if (tag.startsWith('book_status:')) return tag.slice('book_status:'.length) === '追更' ? '追更' : '完本';
  return '完本';
}
function toast(msg) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg; el.classList.add('show');
  clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), 2400);
}

// 站内确认弹窗：不用浏览器原生 confirm，桌面/手机共用同一套皮肤。
// 返回 Promise<boolean>，调用处写 `if (!await askConfirm(...)) return;`。
function askConfirm(message, opts = {}) {
  const { title = '请确认', okText = '确定', cancelText = '取消', danger = false, detail = '' } = opts;
  return new Promise(resolve => {
    const mask = document.createElement('div');
    mask.className = 'modal-mask confirm-mask';
    mask.innerHTML = `<div class="modal confirm-modal" role="dialog" aria-modal="true" aria-labelledby="cf-title">
      <h3 id="cf-title">${esc(title)}</h3>
      <div class="confirm-text">${esc(message)}</div>
      ${detail ? `<div class="confirm-detail">${esc(detail)}</div>` : ''}
      <div class="modal-foot">
        <button class="btn" data-cf="cancel">${esc(cancelText)}</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-cf="ok">${esc(okText)}</button>
      </div>
    </div>`;
    document.body.appendChild(mask);
    const done = v => { document.removeEventListener('keydown', onKey); mask.remove(); resolve(v); };
    const onKey = e => { if (e.key === 'Escape') done(false); };
    document.addEventListener('keydown', onKey);
    mask.querySelector('[data-cf="ok"]').onclick = () => done(true);
    mask.querySelector('[data-cf="cancel"]').onclick = () => done(false);
    mask.onclick = e => { if (e.target === mask) done(false); };
    setTimeout(() => mask.querySelector('[data-cf="ok"]').focus(), 0);
  });
}

// ---- 离线进度账本：网络失败先写本地，下次回到前台回放，保证跨设备/断网不丢位置 ----
const PROGRESS_OUTBOX = 'ink-progress-outbox-v1';
function readProgressOutbox() {
  try { return JSON.parse(localStorage.getItem(PROGRESS_OUTBOX) || '{}') || {}; } catch { return {}; }
}
function writeProgressOutbox(box) {
  try { localStorage.setItem(PROGRESS_OUTBOX, JSON.stringify(box)); } catch {}
}
async function pushProgress(bookId, payload) {
  try {
    await api(`/api/books/${bookId}/progress`, { method: 'PUT', body: JSON.stringify(payload) });
    const box = readProgressOutbox(); delete box[String(bookId)]; writeProgressOutbox(box);
    return true;
  } catch {
    const box = readProgressOutbox();
    box[String(bookId)] = { ...(box[String(bookId)] || {}), ...payload };
    writeProgressOutbox(box);
    return false;
  }
}
async function replayProgressOutbox() {
  const box = readProgressOutbox();
  const ids = Object.keys(box);
  if (!ids.length) return;
  await Promise.all(ids.map(id => pushProgress(id, box[id])));
}
function navigate(path) { location.hash = path; }
// 浏览器标签标题：显示当前所在层级 / 具体书名，多个层级用 · 连接。
function setPageTitle(text) { document.title = text ? `${text} · 墨阅` : '墨阅'; }
// 阅读页内翻章：用 replaceState 换掉当前 hash，不往历史栈压记录。
// 否则每翻一章就多一条历史，物理侧键（后退键）按下时浏览器会「后退」回上一章，
// 与站内翻页打架，表现为「翻页后又弹回、无限循环」。离开阅读页走 navigate 正常压栈。
function navigateRead(path) {
  history.replaceState(null, '', '#' + path);
  route();
}

// 侧栏图标：统一 20×20 线条图标，跟随文字颜色与透明度
const icon = (d) => `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"
  stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICONS = {
  // 书架：两本竖排的书 + 一本斜靠 + 底板
  shelf: icon('<path d="M3.2 4.8h4.2v10.4H3.2z"/><path d="M9 4.8h2.6v10.4H9z"/><path d="M14.3 6l2.2 9.2"/><path d="M3 17.3h14"/>'),
  // 搜书：放大镜
  search: icon('<circle cx="9" cy="9" r="5.2"/><path d="M12.9 12.9l3.9 3.9"/>'),
  // 书源：地球（网络书源）
  sources: icon('<circle cx="10" cy="10" r="6.6"/><path d="M3.4 10h13.2"/><ellipse cx="10" cy="10" rx="3.1" ry="6.6"/>'),
  // 设置：滑杆
  settings: icon('<path d="M3.4 6.6h13.2M3.4 13.4h13.2"/><circle cx="7.6" cy="6.6" r="1.9"/><circle cx="12.6" cy="13.4" r="1.9"/>'),
};

const NAV = [
  { id: 'shelf', icon: ICONS.shelf, label: '书架' },
  { id: 'search', icon: ICONS.search, label: '搜书' },
  { id: 'sources', icon: ICONS.sources, label: '书源' },
  { id: 'settings', icon: ICONS.settings, label: '设置' },
];

function shell(content, active = 'shelf') {
  const isReader = active === 'read';
  const kinds = [...new Set(state.books.map(b => String(b.kind || '未分类').trim()).filter(Boolean))]
    .sort((a, b) => CATEGORIES.indexOf(a) - CATEGORIES.indexOf(b));
  const nav = NAV.map(n => {
    const item = `<button class="nav-item ${n.id === active ? 'active' : ''}" data-nav="${n.id}">
      <span class="icon">${n.icon}</span><span>${n.label}</span></button>`;
    // 书架的子筛选在任何非阅读页都保持展开：去搜书/书源/设置页时不会自动收起
    if (n.id === 'shelf' && !isReader) {
      const statusItems = STATUSES.map(s => `<button class="nav-sub-item ${state.readStatus === s ? 'active' : ''}" data-status="${s}">${s}</button>`).join('');
      // 阅读状态、连载状态、类型三个筛选器互相独立，可以任意叠加
      const serialItems = SERIAL_STATUSES.map(s => `<button class="nav-sub-item ${state.serial === s ? 'active' : ''}" data-serial="${s}">${s}</button>`).join('');
      const kindItems = kinds.map(k => `<button class="nav-sub-item ${state.kind === k ? 'active' : ''}" data-kind="${esc(k)}">${esc(k)}</button>`).join('');
      return item + `<div class="nav-sub">
        <button class="nav-sub-toggle" id="toggle-status">阅读状态 <span>${state.statusExpanded ? '▾' : '▸'}</span></button>
        <div class="nav-status-group ${state.statusExpanded ? '' : 'collapsed'}">
          <button class="nav-sub-item ${state.readStatus === '' ? 'active' : ''}" data-status="">全部</button>
          ${statusItems}
        </div>
        <button class="nav-sub-toggle" id="toggle-serial">连载状态 <span>${state.serialExpanded ? '▾' : '▸'}</span></button>
        <div class="nav-serial-group ${state.serialExpanded ? '' : 'collapsed'}">
          <button class="nav-sub-item ${state.serial === '' ? 'active' : ''}" data-serial="">全部连载</button>
          ${serialItems}
        </div>
        <button class="nav-sub-toggle" id="toggle-kinds">书籍类型 <span>${state.kindsExpanded ? '▾' : '▸'}</span></button>
        <div class="nav-kind-group ${state.kindsExpanded ? '' : 'collapsed'}">
          <button class="nav-sub-item ${state.kind === '' ? 'active' : ''}" data-kind="">全部类型</button>
          ${kindItems}
        </div>
      </div>`;
    }
    if (n.id === 'shelf' && active === 'read') {
      return `<button class="nav-item" data-nav="shelf"><span class="icon">${ICONS.shelf}</span><span>书架</span></button>`;
    }
    return item;
  }).join('');
  app.innerHTML = `<div class="mobile-bar ${isReader ? 'is-reader' : ''}">
      <button class="mb-menu" id="mb-menu" aria-label="菜单">☰</button>
      <span class="mb-brand"><img src="/icon-180.png?v=3" alt="">墨阅</span>
      ${appMenuAvailable ? `<button class="mb-more" id="mb-more" aria-label="更多" title="更多"><svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><circle cx="4.6" cy="10" r="1.45"/><circle cx="10" cy="10" r="1.45"/><circle cx="15.4" cy="10" r="1.45"/></svg></button>` : ''}
    </div>
    <div class="nav-mask" id="nav-mask"></div>
    ${isReader ? '<div class="edge-hot" id="edge-hot" title="悬停展开侧栏"></div>' : ''}
    <div class="layout ${isReader ? 'reader-mode' : ''}">
      <aside class="sidebar" id="sidebar">
        <div class="brand"><img class="brand-mark" src="/icon-180.png?v=3" alt=""><span>墨阅</span></div>
        <nav class="nav">${nav}</nav>
        <div class="sidebar-foot"><span>书卷多情似故人</span><span>晨昏忧乐每相亲</span></div>
      </aside>
      <main class="main">${content}</main>
    </div>`;
  app.querySelectorAll('[data-nav]').forEach(b => b.onclick = () => navigate('/' + b.dataset.nav));
  // 侧栏筛选在其他页面也可见：点了先记条件再跳回书架，不能只在书架页生效
  const onShelfPage = active === 'shelf';
  const pick = (kind, status, serial) => {
    state.kind = kind || ''; state.readStatus = status || ''; state.serial = serial || '';
    if (onShelfPage) applyFilter(state.kind, state.readStatus, state.serial);
    else navigate('/shelf');
  };
  app.querySelectorAll('#sidebar [data-kind]').forEach(b => b.onclick = () => pick(b.dataset.kind, state.readStatus, state.serial));
  app.querySelectorAll('#sidebar [data-serial]').forEach(b => b.onclick = () => pick(state.kind, state.readStatus, b.dataset.serial));
  app.querySelectorAll('#sidebar [data-status]').forEach(b => b.onclick = () => pick(state.kind, b.dataset.status, state.serial));
  // 三个折叠组各自独立：阅读状态 / 连载状态 / 书籍类型
  [['toggle-status', 'statusExpanded', '.nav-status-group'],
   ['toggle-serial', 'serialExpanded', '.nav-serial-group'],
   ['toggle-kinds', 'kindsExpanded', '.nav-kind-group']].forEach(([id, key, sel]) => {
    const toggle = document.getElementById(id);
    if (!toggle) return;
    toggle.onclick = () => {
      state[key] = !state[key];
      const group = app.querySelector(sel);
      if (group) group.classList.toggle('collapsed', !state[key]);
      toggle.querySelector('span').textContent = state[key] ? '▾' : '▸';
    };
  });
  if (isReader) {
    const edge = document.getElementById('edge-hot');
    const sidebar = document.getElementById('sidebar');
    let hideTimer = 0;
    const openNav = () => { clearTimeout(hideTimer); sidebar.classList.add('reveal'); };
    const closeNav = () => { clearTimeout(hideTimer); sidebar.classList.remove('reveal'); };
    edge.onmouseenter = openNav;
    edge.onmousemove = openNav;
    edge.onclick = () => sidebar.classList.toggle('reveal');
    sidebar.onmouseenter = () => clearTimeout(hideTimer);
    sidebar.onmouseleave = () => { hideTimer = setTimeout(closeNav, 140); };
    // 兜底：鼠标已经离开侧栏跑到正文区就收回，不依赖 mouseleave 是否漏触发
    // 用 offsetWidth（布局宽度，不受 left 过渡影响）判断，避免展开动画途中被误判
    document.onmousemove = (e) => {
      if (!sidebar.classList.contains('reveal')) return;
      if (e.clientX > (sidebar.offsetWidth || 212) + 6) closeNav();
    };
  } else {
    document.onmousemove = null;
  }
  // 手机端抽屉：☰ 展开、点遮罩或任一导航项收起
  const mbMenu = document.getElementById('mb-menu');
  const mask = document.getElementById('nav-mask');
  const sidebarEl = document.getElementById('sidebar');
  if (mbMenu && sidebarEl) {
    const closeNav = () => {
      sidebarEl.classList.remove('mobile-open');
      mask.classList.remove('mobile-open');
    };
    mbMenu.onclick = () => {
      const open = sidebarEl.classList.toggle('mobile-open');
      mask.classList.toggle('mobile-open', open);
    };
    mask.onclick = closeNav;
    sidebarEl.querySelectorAll('[data-nav],[data-kind],[data-serial],[data-status]').forEach(b => b.addEventListener('click', closeNav));
  }
  // 顶栏「更多」：只在新版 App 套壳里出现（有 moyueMenu 通道），点击交给原生弹出操作菜单
  const mbMore = document.getElementById('mb-more');
  if (mbMore) mbMore.onclick = () => { try { window.webkit.messageHandlers.moyueMenu.postMessage('open'); } catch (e) {} };
}

function applyFilter(kind, status, serial) {
  state.kind = kind || '';
  state.readStatus = status || '';
  state.serial = serial || '';
  renderShelfList();
  app.querySelectorAll('[data-kind]').forEach(x => x.classList.toggle('active', x.dataset.kind === state.kind));
  app.querySelectorAll('[data-serial]').forEach(x => x.classList.toggle('active', x.dataset.serial === state.serial));
  app.querySelectorAll('[data-status]').forEach(x => x.classList.toggle('active', x.dataset.status === state.readStatus));
  // 侧栏改了条件，顶栏几个下拉要跟着同步，否则两处显示会打架
  const readSel = document.getElementById('read-select');
  const serialSel = document.getElementById('serial-select');
  const kindSel = document.getElementById('kind-select');
  if (readSel) readSel.value = state.readStatus;
  if (serialSel) serialSel.value = state.serial;
  if (kindSel) kindSel.value = state.kind;
}

// 阅读进度：用「已读到第几章 / 总章数」估算，比只有未读/在读/已读更好判断还剩多少
function readRatio(b) {
  const total = Number(b.total_chapters) || 0;
  const idx = Number(b.dur_chapter_index) || 0;
  if (!total || idx <= 0) return 0;
  return Math.min(100, Math.round((idx / total) * 100));
}

const SHELF_SORTS = [
  ['recent', '最近阅读'],
  ['added', '最近加入'],
  ['name', '书名'],
];

function filteredBooks() {
  const q = String(state.q || '').trim().toLowerCase();
  const list = state.books.filter(b => {
    const reading = b.read_status || '未读';
    const hitRead = !state.readStatus || reading === state.readStatus;
    const hitSerial = !state.serial || bookStatusOf(b) === state.serial;
    const hitQ = !q || [b.name, b.author, b.kind, b.intro].some(v => String(v || '').toLowerCase().includes(q));
    return hitRead && hitSerial && hitQ && (!state.kind || (b.kind || '未分类') === state.kind);
  });
  // 排序只在展示层做，不动数据：最近阅读 → 最近加入 → 书名
  const ts = v => Number(v) || 0;
  const sorters = {
    recent: (a, b) => ts(b.progress_at) - ts(a.progress_at) || ts(b.updated_at) - ts(a.updated_at),
    added: (a, b) => ts(b.created_at) - ts(a.created_at),
    progress: (a, b) => readRatio(b) - readRatio(a) || ts(b.progress_at) - ts(a.progress_at),
    name: (a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN'),
  };
  const base = sorters[state.shelfSort] || sorters.recent;
  if (!q) return list.sort(base);
  // 搜索时按命中程度分层：书名完全一致 → 书名以关键词开头 → 书名包含 → 只在作者/类型/简介里命中。
  // 同层内仍按用户选定的排序，避免搜出来的书被无关字段命中的挤到前面。
  const key = normText(q);
  const rank = b => bookMatchRank(b.name, key);
  return list
    .map(b => ({ b, r: rank(b) }))
    .sort((x, y) => x.r - y.r || base(x.b, y.b))
    .map(x => x.b);
}

// 去掉空白/标点/符号再比：书源常给书名加「」·（完结）之类，带符号就匹配不上同名
function normText(s) {
  return String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

// 0 完全同名、1 前缀、2 包含、3 其它（作者/类型/简介命中）
function bookMatchRank(name, key) {
  const n = normText(name);
  if (!key) return 3;
  if (n === key) return 0;
  if (n.startsWith(key)) return 1;
  if (n.includes(key)) return 2;
  return 3;
}

function coverUrl(book) {
  // 同一本书换封面后图片地址仍一样，浏览器可能继续显示旧图；
  // 带上本地文件名做版本号，封面一换 URL 就变，旧缓存不可能再命中。
  return book.cover_local ? `/api/cover/${book.id}?v=${encodeURIComponent(book.cover_local)}` : (book.cover_url || '');
}

// 与后端一致：旧源的 type 字段不可靠，按名称/地址关键词识别非小说
const NON_NOVEL_KW = /漫画|comic|manga|动漫|动画|绘本|有声|听书|音频|语音|视频|影视|图库|壁纸|表情|drama|audiobook|有声书/i;
function isNovelSrc(s) {
  return !NON_NOVEL_KW.test(String(s.name || '')) && !NON_NOVEL_KW.test(String(s.url || ''));
}

// 智能阅读入口：确保有目录后跳到阅读进度章节
async function openReader(bookId) {
  try {
    toast('正在准备阅读…');
    let chapters = await api(`/api/books/${bookId}/chapters`);
    if (!isRestorableChapters(chapters)) {
      const b = await api('/api/books/' + bookId);
      if (b.local) {
        // 本地书只从本地 TXT 恢复，绝不能按书名换到在线源
        toast('正在从本地 TXT 恢复目录…');
        try {
          const r = await api(`/api/books/${bookId}/restore`, { method: 'POST', body: '{}' });
          chapters = await api(`/api/books/${bookId}/chapters`);
          toast(r.kind === 'local' ? `已从本地书恢复 ${chapters.length} 章` : `本地书恢复失败：${r.kind}`);
        } catch (e) { toast('本地书恢复失败：' + e.message); return; }
        if (!isRestorableChapters(chapters)) return;
      } else {
        toast('目录为空，正在自动修复（可能需要十几秒）…');
        try {
          const r = await api(`/api/books/${bookId}/repair`, { method: 'POST', body: '{}' });
          chapters = await api(`/api/books/${bookId}/chapters`);
          toast(r.fallback ? `已自动切换到「${r.source}」并获取 ${chapters.length} 章` : `已获取 ${chapters.length} 章`);
        } catch (e) { toast('自动修复失败：' + e.message + '，请到详情页换源'); return; }
        if (!isRestorableChapters(chapters)) { toast('目录获取失败，请到详情页「一键换源」'); return; }
      }
    }
    const b = await api('/api/books/' + bookId);
    // 与阅读页内部定位逻辑一致：先按标题精确匹配上次读到的位置，匹配不到再用序号回退。
    // 序号可能是脏值（如 -1），必须夹到 [0, len-1]，否则 chapters[-1] 为 undefined、读 .id 直接抛错。
    let idx = chapters.findIndex(c => c.title && c.title === b.dur_chapter_title);
    if (idx < 0) idx = Math.min(Math.max(0, Number(b.dur_chapter_index) || 0), chapters.length - 1);
    navigate(`/read/${bookId}/${chapters[idx].id}`);
  } catch (e) { toast('打开失败: ' + e.message); }
}

// ---------- 书架（只读：书名/作者/类型/简介 + 状态与书源标记） ----------
// 书名折成两行时给卡片打 .title-wrap：简介让出一行，卡片总高保持不变。
// 用书名实际渲染高度和单行行高比较，不用字数猜（中英文/符号宽度差异大）。
function fitWrappedTitles() {
  const grid = document.getElementById('shelf-list');
  if (!grid) return;
  grid.querySelectorAll('.shelf-item').forEach(item => {
    const name = item.querySelector('.shelf-name');
    if (!name) return;
    const lh = parseFloat(getComputedStyle(name).lineHeight) || 22;
    item.classList.toggle('title-wrap', name.getBoundingClientRect().height > lh * 1.5);
  });
}
function renderShelfList() {
  const grid = document.getElementById('shelf-list');
  if (!grid) return;
  const books = filteredBooks();
  const countEl = document.getElementById('shelf-count');
  if (countEl) {
    const parts = [state.readStatus, state.serial, state.kind].filter(Boolean);
    if (state.q) parts.push(`搜「${state.q}」`);
    countEl.textContent = `(${books.length}${parts.length ? ' · ' + parts.join(' · ') : ''})`;
  }
  if (!books.length) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1">${state.q ? `没有匹配「${esc(state.q)}」的书` : '该条件下暂无书籍'}</div>`;
    return;
  }
  grid.innerHTML = books.map(b => {
    const cover = coverUrl(b);
    const bookStatus = bookStatusOf(b);
    const serial = bookStatus === '追更';
    const statusText = serial ? (b.has_update ? '更新' : '追更') : '完本';
    const statusClass = serial ? (b.has_update ? 'is-serial is-updated' : 'is-serial') : 'is-done';
    const reading = b.read_status || '未读';
    const readClass = reading === '已读' ? 'is-read' : reading === '在读' ? 'is-reading' : 'is-unread';
    return `<div class="shelf-item" data-id="${b.id}" title="点击阅读">
      <div class="shelf-cover" data-edit="${b.id}" title="查看书籍信息">
        ${cover ? `<img src="${esc(cover)}" alt="" loading="lazy"
            onload="this.dataset.ok='1'"
            onerror="this.style.display='none';var ph=this.nextElementSibling;if(ph)ph.style.display='flex'">
          <div class="cover-ph" style="display:none">📖</div>` : `<div class="cover-ph">📖</div>`}
      </div>
      <div class="shelf-info">
        <div class="shelf-name-row">
          <div class="shelf-name">${esc(b.name)}</div>
          <span class="read-badge ${readClass}">${reading}</span>
          <span class="shelf-status ${statusClass}">${statusText}</span>
        </div>
        <div class="shelf-field"><span class="shelf-key">作者</span><span class="shelf-value">${esc(b.author || '未知')}</span></div>
        <div class="shelf-field"><span class="shelf-key">类型</span><span class="shelf-value">${esc(b.kind || '未分类')}</span></div>
        <div class="shelf-intro"><span class="shelf-key">简介</span><div class="shelf-intro-text">${esc(indentIntro(formatIntroBreaks(b.intro || '暂无简介')))}</div></div>
      </div>
    </div>`;
  }).join('');
  fitWrappedTitles();
  grid.querySelectorAll('.shelf-item').forEach(el => el.onclick = () => openReader(el.dataset.id));
  grid.querySelectorAll('[data-edit]').forEach(el => el.onclick = (e) => {
    e.stopPropagation();
    navigate('/book/' + el.dataset.edit);
  });
}

// 书架加载后静默检查追更书有没有新章节；服务端有 6 小时间隔，不会每次刷新都抓源
async function refreshBookUpdates() {
  if (Date.now() - updateCheckAt < 10 * 60 * 1000) return;
  updateCheckAt = Date.now();
  try {
    const r = await api('/api/books/check-updates', { method: 'POST', body: '{}' });
    if (!r.updated) return;
    state.books = await api('/api/books');
    if (document.getElementById('shelf-list')) renderShelfList();
  } catch {}
}

async function viewShelf() {
  try {
    state.books = await api('/api/books');
  } catch (e) { toast('载入失败: ' + e.message); }
  const kinds = [...new Set(state.books.map(b => String(b.kind || '未分类').trim()).filter(Boolean))];
  shell(`<div class="page-head"><div>
      <div class="page-title">书架 <span id="shelf-count" style="font-size:16px;color:var(--ink-2)"></span></div>
      <div class="page-sub">共 ${state.books.length} 本 · ${kinds.length} 个类型</div>
    </div><div class="shelf-actions">
      <div class="shelf-search" title="在已加入书架的书里搜书名 / 作者 / 简介">
        <span class="shelf-search-icon">${ICONS.search}</span>
        <input class="input" id="shelf-q" type="search" placeholder="搜索书架" value="${esc(state.q)}" autocomplete="off">
      </div>
      <button class="btn" id="btn-import">本地书仓</button>
    </div></div>
    <div class="filter-bar">
      <div class="status-tabs">
        <button class="status-tab ${state.readStatus === '' ? 'active' : ''}" data-status="">全部</button>
        ${STATUSES.map(s => `<button class="status-tab ${state.readStatus === s ? 'active' : ''}" data-status="${s}">${s}</button>`).join('')}
      </div>
      <div class="filter-selects">
        <!-- 手机端把阅读状态也收成下拉，三个筛选器才能并在一排（桌面端仍用标签） -->
        <label class="kind-select only-mobile" title="按阅读状态筛选，可与连载状态、类型叠加">
          <select id="read-select">
            <option value="" ${state.readStatus === '' ? 'selected' : ''}>全部阅读</option>
            ${STATUSES.map(s => `<option value="${s}" ${state.readStatus === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
        </label>
        <label class="kind-select" title="按连载状态筛选，可与类型、阅读状态叠加">
          <select id="serial-select">
            <option value="" ${state.serial === '' ? 'selected' : ''}>全部状态</option>
            ${SERIAL_STATUSES.map(s => `<option value="${s}" ${state.serial === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
        </label>
        <label class="kind-select" title="按类型筛选，可与连载状态、阅读状态叠加">
          <select id="kind-select">
            <option value="" ${state.kind === '' ? 'selected' : ''}>全部类型</option>
            ${kinds.map(k => `<option value="${esc(k)}" ${state.kind === k ? 'selected' : ''}>${esc(k)}</option>`).join('')}
          </select>
        </label>
        <label class="kind-select sort-select" title="书架排序方式">
          <select id="sort-select">
            ${SHELF_SORTS.map(([v, t]) => `<option value="${v}" ${state.shelfSort === v ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
        </label>
      </div>
    </div>
    <div id="shelf-list" class="shelf-list"></div>`, 'shelf');
  document.getElementById('btn-import').onclick = openImport;
  // 书架内搜书：只过滤已加入的书，在线搜源走侧栏「搜书」
  const qEl = document.getElementById('shelf-q');
  qEl.oninput = () => { state.q = qEl.value.trim(); renderShelfList(); };
  qEl.onkeydown = e => { if (e.key === 'Escape') { qEl.value = ''; state.q = ''; renderShelfList(); } };
  const sortEl = document.getElementById('sort-select');
  sortEl.onchange = () => {
    state.shelfSort = sortEl.value;
    localStorage.setItem('ink-shelf-sort', sortEl.value);
    renderShelfList();
  };
  // 三个下拉各改各的维度，互不清空对方
  document.getElementById('read-select').onchange = e => applyFilter(state.kind, e.target.value, state.serial);
  document.getElementById('serial-select').onchange = e => applyFilter(state.kind, state.readStatus, e.target.value);
  document.getElementById('kind-select').onchange = e => applyFilter(e.target.value, state.readStatus, state.serial);
  app.querySelectorAll('.page-head ~ * [data-status]').forEach(b => {
    b.onclick = () => applyFilter(state.kind, b.dataset.status, state.serial);
  });
  renderShelfList();
  refreshBookUpdates();
}

// ---------- 搜索书籍 ----------
function remoteCover(url, sourceId) {
  if (!url || !/^https?:\/\//i.test(url)) return '';
  return `/api/remote-cover?url=${encodeURIComponent(url)}${sourceId ? '&sourceId=' + encodeURIComponent(sourceId) : ''}`;
}

// 搜索结果点封面看大图；图挂了就退回首字占位，不影响试读与加书
function openCoverPreview(url, name, sourceName, sourceId) {
  if (!url) return toast('该书源没有提供封面');
  const mask = document.createElement('div');
  mask.className = 'modal-mask cover-modal';
  mask.innerHTML = `<div class="cover-preview-box">
    <div class="cover-preview-head"><b>${esc(name)}</b><button class="btn btn-sm" id="cp-close">关闭</button></div>
    <div class="cover-preview-body"><img src="${esc(remoteCover(url, sourceId))}" alt=""
      onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><div class="cover-ph" style="display:none">📖</div></div>
    <div class="hint" style="margin:10px 0 0">${esc(sourceName || '书源封面')}</div>
  </div>`;
  document.body.appendChild(mask);
  mask.querySelector('#cp-close').onclick = () => mask.remove();
  mask.onclick = e => { if (e.target === mask) mask.remove(); };
}

// 搜索结果可用性探测队列：低并发，逐个抓目录得到章数/最后章
const probeQueue = [];
let probeRunning = 0;
function enqueueProbe(book, el, prefix) {
  probeQueue.push({ book, el, prefix });
  runProbeQueue();
}
async function runProbeQueue() {
  if (probeRunning >= 2 || !probeQueue.length) return;
  probeRunning++;
  const job = probeQueue.shift();
  try {
    const d = await api('/api/probe', { method: 'POST', body: JSON.stringify({
      bookUrl: job.book.bookUrl, origin: job.book.origin, sourceId: job.book.sourceId, name: job.book.name,
    }) });
    if (!job.el.isConnected) return;
    job.el.innerHTML = job.prefix + (d.ok
      ? ` <span class="probe-ok">${d.chapters}章</span> · ${d.ms}ms · ${esc(String(d.lastChapter || '').slice(0, 24))}`
      : ' <span class="probe-fail">不可读</span>');
  } catch { if (job.el.isConnected) job.el.innerHTML = job.prefix + ' <span class="probe-fail">不可读</span>'; }
  finally { probeRunning--; runProbeQueue(); }
}

async function viewSearch() {
  // 已在书架的书直接标出来：同一本书在不同书源里地址不同、作者还可能被抓错，
  // 所以只按书名（去标点空白）判断，与后端 /api/books/add 的判重口径保持一致。
  const normName = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  const shelfNames = new Set();
  try {
    const list = await api('/api/books') || [];
    for (const x of list) if (x.in_shelf !== 0) shelfNames.add(normName(x.name));
  } catch {}
  const onShelf = b => shelfNames.has(normName(b.name));
  shell(`<div class="page-head"><div>
      <div class="page-title">搜索书籍</div>
      <div class="page-sub">并发搜索所有启用的书源，结果实时汇总；可先试读再决定加入书架</div>
    </div></div>
    <div class="search-bar">
      <input class="input" id="q" placeholder="输入书名或作者，回车搜索…" autofocus>
      <button class="btn btn-primary" id="btn-search">搜索</button>
    </div>
    <div class="search-opts">
      <label class="check"><select id="q-by" class="input">
        <option value="name">按书名</option>
        <option value="author">按作者</option>
      </select></label>
      <label class="check"><input type="checkbox" id="q-strict"> 强匹配（只要完全一致）</label>
      <label class="check"><input type="checkbox" id="q-all"> 搜索全部书源（很慢，默认只搜已测可用源）</label>
    </div>
    <div id="search-status" class="status-line"></div>
    <div id="search-results" class="result-list"></div>`, 'search');
  const q = document.getElementById('q');
  // 搜书封面补全：不少书源的搜索页不带封面（或给的不是图片地址），详情页才有——
  // 加入书架后能看到封面，就是因为加书会抓详情页。这里只对滚到视野附近的条目按需补，
  // 低并发、带缓存；重新搜索时断开旧观察器，离开页面后残留任务直接丢弃。
  let coverIO = null;
  const doSearch = () => {
    const keyword = q.value.trim();
    if (!keyword) return;
    const status = document.getElementById('search-status');
    const results = document.getElementById('search-results');
    if (coverIO) { coverIO.disconnect(); coverIO = null; }
    results.innerHTML = ''; status.textContent = '正在连接书源…';
    const all = document.getElementById('q-all')?.checked ? '&all=1' : '';
    const by = document.getElementById('q-by')?.value === 'author' ? 'author' : 'name';
    const strict = document.getElementById('q-strict')?.checked ? '&strict=1' : '';
    const es = new EventSource('/api/search?q=' + encodeURIComponent(keyword) + '&by=' + by + strict + all);
    es.addEventListener('meta', e => {
      const m = JSON.parse(e.data);
      authorNames = m.authorNames || [];
      status.textContent = `共 ${m.total} 个书源` + (by === 'author' && authorNames.length ? ` · 已按书仓匹配到《${esc(authorNames[0])}》等书名搜索` : '');
    });
    // 先攒一批再按“书名完全一致 → 前缀命中 → 包含 → 其他”排序，避免精确书名被相似书挤到后面
    // shown 按归一书名索引已渲染条目：同一本书不同源的结果合并字段（作者/封面/简介互补），不再并排重复显示
    const pendingExact = [], pendingFuzzy = [], shown = new Map();
    const norm = normText;
    const key = norm(keyword);
    // 按作者搜两阶段：后端会下发从书仓翻译出的书名，rank 必须与后端同口径，
    // 否则两阶段搜到的书（作者字段可能为空）会被这里当成不命中而藏掉。
    let authorNames = [];
    const rank = (b) => by === 'author' ? authorResultRank(b, key, authorNames) : bookMatchRank(b.name, key);
    const keep = (b) => strictFlag ? rank(b) === 0 : (by === 'author' ? rank(b) <= 2 : true);
    const strictFlag = document.getElementById('q-strict')?.checked === true;
    let flushTimer = null;
    // 封面补全队列：同一时间最多 2 个查询，避免拖慢书源搜索
    const coverQueue = [];
    const coverWaiting = new Map();
    let coverBusy = 0;
    const io = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        io.unobserve(en.target);
        const job = coverWaiting.get(en.target);
        if (job) { coverWaiting.delete(en.target); coverQueue.push(job); }
      }
      runCoverQueue();
    }, { rootMargin: '260px 0px' }) : null;
    coverIO = io;
    const enqueueCover = (el, book, src) => {
      if (!el.isConnected || coverWaiting.has(el)) return;
      const job = { el, book, src };
      if (!io) { coverQueue.push(job); runCoverQueue(); return; }
      coverWaiting.set(el, job);
      io.observe(el);
    };
    async function runCoverQueue() {
      while (coverBusy < 2 && coverQueue.length) {
        const job = coverQueue.shift();
        if (!job.el.isConnected) continue;
        const box = job.el.querySelector('.result-cover');
        if (!box || box.classList.contains('has-cover')) continue;
        coverBusy++;
        lookupCover(job).finally(() => { coverBusy--; runCoverQueue(); });
      }
    }
    async function lookupCover({ el, book, src }) {
      try {
        const d = await api('/api/search-cover', { method: 'POST', body: JSON.stringify({
          name: book.name, author: book.author, bookUrl: book.bookUrl, sourceId: book.sourceId || src.id,
        }) });
        const url = d && d.coverUrl;
        if (!url || !el.isConnected) return;
        const box = el.querySelector('.result-cover');
        if (!box || box.classList.contains('has-cover')) return;
        // 回写到结果对象：点封面看大图、加入书架都会带上这份封面
        book.coverUrl = url;
        book.coverSourceId = book.sourceId || src.id;
        const img = document.createElement('img');
        img.src = remoteCover(url, book.coverSourceId); img.alt = ''; img.loading = 'lazy';
        img.onerror = () => { img.remove(); box.classList.remove('has-cover'); box.title = '暂无封面'; };
        box.classList.add('has-cover');
        box.title = '查看封面大图';
        box.insertBefore(img, box.firstChild);
      } catch {}
    }
    const appendResult = (b, src) => {
      // 同一本书的多个源：作者相同或一方为空即视为同一本，把缺失字段补进已显示条目，不再另起一行
      for (const rec of shown.get(norm(b.name)) || []) {
        if (!sameBookGroup(rec.book, b)) continue;
        if (mergeSearchBook(rec.book, b, src.id)) {
          // 封面可能来自补进来的源，重新解析代理地址（带该源 id 才能过防盗链）
          const cover = remoteCover(rec.book.coverUrl, rec.book.coverSourceId || rec.src.id);
          const box = rec.el.querySelector('.result-cover');
          if (cover && !box.classList.contains('has-cover')) {
            box.classList.add('has-cover');
            box.title = '查看封面大图';
            const img = document.createElement('img');
            img.src = cover; img.alt = ''; img.loading = 'lazy';
            img.onerror = () => {
              img.style.display = 'none';
              box.classList.remove('has-cover'); box.title = '暂无封面';
              enqueueCover(rec.el, rec.book, rec.src);
            };
            box.insertBefore(img, box.firstChild);
          }
          rec.el.querySelector('.result-author').innerHTML =
            `${esc(rec.book.author)} · ${esc(rec.book.kind || '')}`;
          rec.el.querySelector('.result-intro').textContent = indentIntro(rec.book.intro || '暂无简介');
          // 补到简介后，最早那条可能带「最新章节」，也同步过来
          if (rec.book.latestChapter) {
            const last = rec.el.querySelector('.src-last');
            if (last) last.textContent = '最新：' + rec.book.latestChapter;
            else rec.el.querySelector('.result-source').insertAdjacentHTML('beforeend',
              `<span class="src-last">最新：${esc(rec.book.latestChapter)}</span>`);
          }
        }
        return;
      }
      const exact = rank(b) === 0;
      // 同名结果不占模糊结果的名额，否则书源多时精确书名会被相似书顶掉、根本看不见
      const cap = exact ? 80 : 120;
      const same = exact ? results.querySelectorAll('.result-item[data-exact="1"]').length
        : results.querySelectorAll('.result-item:not([data-exact="1"])').length;
      if (same >= cap) return;
      const cover = remoteCover(b.coverUrl, src.id);
      const el = document.createElement('div');
      el.className = 'result-item';
      if (exact) el.dataset.exact = '1';
      // 登记归一书名 → 条目，供后续同源结果合并字段
      const nameKey = norm(b.name);
      if (!shown.has(nameKey)) shown.set(nameKey, []);
      shown.get(nameKey).push({ book: b, src, el });
      const already = onShelf(b);
      el.innerHTML = `<div class="result-cover ${cover ? 'has-cover' : ''}" title="${cover ? '查看封面大图' : '暂无封面'}">
          ${cover ? `<img src="${esc(cover)}" alt="" loading="lazy">` : ''}
          <span class="cover-letter">${esc((b.name || '书').slice(0, 1))}</span>
        </div>
        <div class="result-info">
          <div class="result-name">${esc(b.name)}${exact ? '<span class="exact-badge">书名一致</span>' : ''}${already ? '<span class="exact-badge">已在书架</span>' : ''}</div>
          <div class="result-author">${esc(b.author)} · ${esc(b.kind || '')}</div>
          <div class="result-intro">${esc(indentIntro(b.intro || '暂无简介'))}</div>
          <div class="result-source">
            <span class="src-name">${esc(src.name)}</span>
            <span class="src-stat" data-stat>探测中…</span>
            ${b.latestChapter ? `<span class="src-last">最新：${esc(b.latestChapter)}</span>` : ''}
          </div>
        </div>
        <div class="result-actions">
          <button class="btn btn-sm" data-act="preview">试读</button>
          <button class="btn btn-sm btn-primary" data-act="add" ${already ? 'disabled' : ''}>${already ? '已在书架' : '加入书架'}</button>
        </div>`;
      el.querySelector('.result-cover').onclick = () => openCoverPreview(b.coverUrl, b.name, src.name, b.coverSourceId || src.id);
      el.querySelector('[data-act="preview"]').onclick = () => openPreview(b, src);
      const addBtn = el.querySelector('[data-act="add"]');
      if (addBtn && !already) addBtn.onclick = async (ev) => {
        ev.target.disabled = true; ev.target.textContent = '加入中';
        try {
          const r = await api('/api/books/add', { method: 'POST', body: JSON.stringify({ ...b, sourceId: src.id }) });
          if (r && r.exists) {
            ev.target.textContent = '已在书架';
            toast(`《${b.name}》已经在书架上了`);
          } else {
            ev.target.textContent = '已加入'; toast('已加入书架，目录会在后台自动获取');
          }
        } catch (err) { toast(err.message); ev.target.disabled = false; ev.target.textContent = '加入书架'; }
      };
      // 同名结果一律落在模糊结果之前：晚到的书源也能置顶，而不是被追加到列表末尾
      if (exact) {
        const firstFuzzy = results.querySelector('.result-item:not([data-exact="1"])');
        if (firstFuzzy) results.insertBefore(el, firstFuzzy); else results.appendChild(el);
      } else results.appendChild(el);
      // 没封面、或封面图加载失败，都进补全队列（按需查询，等条目快滚到视野再发起）
      const coverBox = el.querySelector('.result-cover');
      const coverImg = coverBox.querySelector('img');
      if (coverImg) coverImg.onerror = () => {
        coverImg.style.display = 'none';
        coverBox.classList.remove('has-cover'); coverBox.title = '暂无封面';
        enqueueCover(el, b, src);
      };
      else enqueueCover(el, b, src);
      const stat = el.querySelector('[data-stat]');
      const latency = src.latency || src.last_ms;
      const base = latency ? `<span class="latency ${latency > 5000 ? 'slow' : ''}">${latency}ms</span>` : '';
      stat.innerHTML = base + ' 探测中…';
      enqueueProbe(b, stat, base);
    };
    const flush = () => {
      clearTimeout(flushTimer); flushTimer = null;
      const batch = pendingFuzzy.splice(0);
      batch.sort((a, b) => rank(a.b) - rank(b.b) || a.seq - b.seq);
      batch.forEach(x => appendResult(x.b, x.src));
    };
    es.addEventListener('result', e => {
      const d = JSON.parse(e.data);
      d.books.forEach(b => {
        if (!keep(b)) return;
        const item = { b, src: d.source, seq: pendingExact.length + pendingFuzzy.length };
        if (rank(b) === 0) { pendingExact.push(item); appendResult(b, d.source); }
        else pendingFuzzy.push(item);
      });
      if (!flushTimer) flushTimer = setTimeout(flush, 1800);
    });
    es.addEventListener('progress', e => {
      const d = JSON.parse(e.data);
      status.textContent = `已完成 ${d.done}/${d.total} 个书源`;
    });
    es.addEventListener('done', () => { flush(); status.textContent = '搜索完成'; es.close(); });
    es.onerror = () => { flush(); status.textContent = '连接中断'; es.close(); };
  };
  document.getElementById('btn-search').onclick = doSearch;
  q.onkeydown = e => { if (e.key === 'Enter') doSearch(); };
}

// 试读：临时写入一本不在书架的书，直接进入正式阅读器；退出不加入则自动删除
async function openPreview(b, src) {
  toast('正在准备试读…');
  try {
    const d = await api('/api/preview/open', { method: 'POST', body: JSON.stringify({
      ...b, sourceId: b.sourceId || src.id,
    }) });
    if (!d.chapterId) return toast('试读失败：未获取到可阅读的章节');
    sessionStorage.setItem('ink-preview', JSON.stringify({ id: d.id, session: d.session }));
    navigate(`/read/${d.id}/${d.chapterId}`);
  } catch (e) { toast('试读失败：' + e.message); }
}

// ---------- 本地书库：完整导出 / 替换 / 同步 ----------
// 是否本地书以服务端为准：保存成功后这本书会当场切成本地书，面板要跟着换形态
async function loadLocalActions(id) {
  const box = document.getElementById('local-actions');
  if (!box) return;
  try {
    const [info, book] = await Promise.all([api('/api/books/' + id + '/local-file'), api('/api/books/' + id)]);
    const isLocal = Boolean(book.local);
    if (isLocal) {
      box.innerHTML = `<div class="hint" style="margin:12px 0 0">${info.changed ? '<span style="color:var(--accent)">原文件有更新，建议同步一次。</span>' : '原文件与站内一致'}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-sm btn-primary" id="btn-sync-from-local">从原文件同步</button>
          <button class="btn btn-sm" id="btn-sync-local">立即写回原文件</button>
        </div>`;
      document.getElementById('btn-sync-local').onclick = async () => {
        const r = await api('/api/books/' + id + '/sync-local', { method: 'POST', body: '{}' });
        toast(r.synced.length ? `已写回 ${r.synced.length} 个文件` : '未找到可写回的本地文件');
      };
      document.getElementById('btn-sync-from-local').onclick = async () => {
        if (!await askConfirm('将重新读取原文件并更新站内目录与正文；站内手改的章节会保留，书名/封面/简介不动。继续？', { okText: '开始同步' })) return;
        try {
          const r = await api('/api/books/' + id + '/sync-from-local', { method: 'POST', body: '{}' });
          const bits = [`共 ${r.chapters} 章`];
          if (r.changed) bits.push(`更新 ${r.changed} 章`);
          if (r.added) bits.push(`新增 ${r.added} 章`);
          if (r.removed) bits.push(`原文件已删 ${r.removed} 章`);
          if (r.kept) bits.push(`保留手改 ${r.kept} 章`);
          toast('已从原文件同步：' + bits.join('，'));
          invalidateChapters(id);
          viewBook(id);
        } catch (e) { toast(e.message); }
      };
    } else {
      box.innerHTML = `<div class="hint" style="margin:12px 0 0">保存为 UTF-8 无 BOM 的 TXT，目录：${esc(info.dir)}</div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px">
          <button class="btn btn-sm btn-primary" id="btn-save-local">${info.exists ? '替换本地书籍' : '保存到本地书库'}</button>
          <span class="hint save-tip" id="save-local-tip"></span>
        </div>`;
      document.getElementById('btn-save-local').onclick = async () => {
        // 覆盖本地书库里的同名 TXT 是不可恢复操作，先确认再动手
        if (info.exists && !await askConfirm(
          `会用站内正文覆盖本地书库里的《${info.file}》，原文件内容不可恢复。继续？`,
          { danger: true, okText: '覆盖本地文件' })) return;
        saveToLocal(id, info.exists);
      };
      // 中途退过页面的话，任务可能还在后台跑，把进度接回来
      syncSaveJob(id, box);
    }
  } catch (e) { box.textContent = '本地书库状态获取失败：' + e.message; }
}

// 保存任务跑在服务端：这里只是「看进度」，页面切走就停表，任务照旧往下跑
const saveWatch = new Map();
function stopSaveWatch(id) {
  const t = saveWatch.get(id);
  if (t) { clearTimeout(t); saveWatch.delete(id); }
}
function syncSaveJob(id, box, { announce = true } = {}) {
  stopSaveWatch(id);
  const tick = async () => {
    if (!document.body.contains(box)) { saveWatch.delete(id); return; }
    const btn = box.querySelector('#btn-save-local');
    const tip = box.querySelector('#save-local-tip');
    let s;
    try { s = await api(`/api/books/${id}/save-local/status`); }
    catch { saveWatch.set(id, setTimeout(tick, 4000)); return; }

    if (!s || s.status === 'idle') {
      if (btn) btn.disabled = false;
      if (tip) tip.textContent = '';
      saveWatch.delete(id);
      return;
    }
    if (s.status === 'running') {
      if (btn) { btn.disabled = true; btn.textContent = s.total ? `保存中 ${s.done}/${s.total}` : '保存中…'; }
      if (tip) tip.textContent = '后台运行，可随时退出';
      saveWatch.set(id, setTimeout(tick, 1500));
      return;
    }
    saveWatch.delete(id);
    const seenKey = `ink-save-done:${id}`;
    if (s.status === 'done') {
      if (btn) btn.disabled = false;
      if (tip) tip.textContent = '';
      // 同一次结果只处理一遍，否则重渲染面板会再拉一次 status 形成死循环
      if (localStorage.getItem(seenKey) !== String(s.finishedAt)) {
        localStorage.setItem(seenKey, String(s.finishedAt));
        if (announce) toast(`已保存 ${s.file}（共 ${s.count} 章），已转为本地书`);
        loadLocalActions(id); // 重渲染：保存完已切成本地书，面板换成同步形态
      }
      return;
    }
    if (s.status === 'cancelled') {
      const stopKey = `ink-save-stop:${id}`;
      if (localStorage.getItem(stopKey) !== String(s.finishedAt)) {
        localStorage.setItem(stopKey, String(s.finishedAt));
        toast('已停止保存，已抓到的正文仍留在站内');
        loadLocalActions(id);
      }
      return;
    }
    if (btn) { btn.disabled = false; btn.textContent = '重新保存'; }
    if (tip) tip.textContent = '';
    toast(s.error || '保存失败');
  };
  tick();
}

async function saveToLocal(id, replace) {
  const btn = document.getElementById('btn-save-local');
  if (btn) { btn.disabled = true; btn.textContent = '准备中…'; }
  try {
    await api(`/api/books/${id}/save-local`, { method: 'POST', body: JSON.stringify({ replace }) });
  } catch (e) {
    toast(e.message);
    if (btn) { btn.disabled = false; btn.textContent = replace ? '替换本地书籍' : '保存到本地书库'; }
    return;
  }
  const box = document.getElementById('local-actions');
  if (box) syncSaveJob(id, box); else toast('已开始保存，可在详情页查看进度');
}

// ---------- 书籍详情（默认只读，编辑需显式开启） ----------
async function viewBook(id) {
  try {
    const [b, chapters] = await Promise.all([api('/api/books/' + id), api(`/api/books/${id}/chapters`)]);
    state.books = await api('/api/books');
    setPageTitle(b.name);
    const status = b.read_status || '未读';
    const bookStatus = bookStatusOf(b);
    const kindOptions = [...new Set([...CATEGORIES, b.kind].filter(Boolean))]
      .map(k => `<option value="${esc(k)}" ${k === b.kind ? 'selected' : ''}>${esc(k)}</option>`).join('');
    shell(`<div class="page-head">
      <div><button class="btn btn-sm" onclick="location.hash='/shelf'">← 书架</button></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-primary" id="btn-read">开始阅读</button>
        <button class="btn" id="btn-switch">一键换源</button>
        <button class="btn" id="btn-refresh-info">刷新书籍信息</button>
        <button class="btn" id="btn-cache-book">整书离线缓存</button>
        <button class="btn" id="btn-fetch">刷新目录</button>
        ${!b.local ? '<button class="btn" id="btn-repair">修复阅读</button><button class="btn" id="btn-deep-repair">深度换源</button>' : ''}
        <button class="btn btn-danger" id="btn-delete">删除</button>
      </div>
    </div>
    <div class="detail-layout">
      <div class="detail-left">
        <img class="detail-cover" id="detail-cover" src="${esc(coverUrl(b))}" alt="" onerror="this.style.visibility='hidden'">
        <button class="btn btn-sm" id="btn-edit-info" style="width:100%;margin-top:12px">编辑信息</button>
        <button class="btn btn-sm" id="btn-find-cover" style="width:100%;margin-top:8px">找封面</button>
        <div id="cover-find-result" class="net-meta-result"></div>
      </div>
      <div>
        <div id="info-view">
          <div class="info-row"><label>书名</label><div class="detail-value">${esc(b.name)}</div></div>
          <div class="info-row"><label>作者</label><div class="detail-value">${esc(b.author || '未知')}</div></div>
          <div class="info-row"><label>类型</label><div class="detail-value">${esc(b.kind || '未分类')}</div></div>
          <div class="info-row"><label>简介</label><div class="detail-value detail-intro">${esc(indentIntro(formatIntroBreaks(b.intro || '暂无简介')))}</div></div>
          <div class="meta-btn-row"><button class="btn btn-sm btn-find-intro">找简介</button></div>
          <div id="intro-find-result" class="net-meta-result"></div>
          <div class="info-row"><label>当前书源</label><div class="detail-value accent-value">${esc(b.source_name || '本地书籍')}</div></div>
          <div class="info-row"><label>目录</label><div class="detail-value">共 ${chapters.length} 章</div></div>
          <div class="info-row cache-info-row"><label>离线缓存</label><div class="detail-value"><div class="cache-bar" id="detail-cache-bar"></div></div></div>
        </div>
        <div id="info-edit" style="display:none">
          <div class="info-row"><label>书名</label><input class="input" id="f-name" value="${esc(b.name)}"></div>
          <div class="info-row"><label>作者</label><input class="input" id="f-author" value="${esc(b.author)}"></div>
          <div class="info-row"><label>类型</label><select class="select" id="f-kind">${kindOptions}</select></div>
          <div class="info-row"><label>简介</label><textarea class="textarea" id="f-intro" rows="5">${esc(b.intro)}</textarea></div>
          <div class="meta-btn-row"><button class="btn btn-sm btn-find-intro">找简介</button></div>
          <div class="info-row"><label>封面地址</label><input class="input" id="f-cover" value="${esc(b.cover_url)}" placeholder="https://..."></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin:4px 0 18px">
            <button class="btn btn-primary" id="btn-save-info">保存信息</button>
            <button class="btn" id="btn-cancel-info">取消</button>
            <button class="btn btn-sm" id="btn-save-cover">保存并下载封面</button>
          </div>
        </div>
        <div class="status-pair">
          <div class="info-row"><label>阅读状态</label>
            <select class="select status-select" id="f-status">${STATUSES.map(s => `<option value="${s}" ${s === status ? 'selected' : ''}>${s}</option>`).join('')}</select>
          </div>
          <div class="info-row"><label>书籍状态</label>
            <div style="display:flex;align-items:center;gap:8px;flex:1;min-width:0">
              <select class="select status-select" id="f-book-status">
                <option value="完本" ${bookStatus === '完本' ? 'selected' : ''}>完本</option>
                <option value="追更" ${bookStatus === '追更' ? 'selected' : ''}>追更</option>
              </select>
              <button class="btn btn-sm" id="btn-status-auto" title="按书源状态和目录末尾（完本感言 / 大结局 / 新书广告）重新判定，人工选过的状态不会被动">重新判定</button>
            </div>
          </div>
        </div>
        <div id="local-actions" class="local-actions"></div>
        <div style="margin-top:18px;padding-top:16px;border-top:1px solid var(--line)">
          <div style="margin-bottom:10px"><b>章节目录</b>
            <span style="color:var(--ink-2);font-size:13px">共 ${chapters.length} 章</span></div>
          <div class="chapter-list">
            ${chapters.length ? chapters.map(c => `<div class="chapter-link">
              <a href="#/read/${id}/${c.id}">${esc(c.title)}</a></div>`).join('')
              : '<div style="color:var(--ink-2);font-size:13px">暂无目录。点击「开始阅读」或「刷新目录」从书源获取，也可用「一键换源」换一个可用书源。</div>'}
          </div>
        </div>
      </div>
    </div>`, 'shelf');

    // 找简介的结果始终紧跟简介：切到编辑态就挪到 textarea 下面，切回只读再挪回原处
    const introFindBox = document.getElementById('intro-find-result');
    const introViewAnchor = document.querySelector('#info-view .meta-btn-row');
    const introEditAnchor = document.querySelector('#info-edit .meta-btn-row');
    document.getElementById('btn-edit-info').onclick = () => {
      const view = document.getElementById('info-view');
      const edit = document.getElementById('info-edit');
      const editing = edit.style.display === 'none';
      view.style.display = editing ? 'none' : 'block';
      edit.style.display = editing ? 'block' : 'none';
      (editing ? introEditAnchor : introViewAnchor).after(introFindBox);
      document.getElementById('btn-edit-info').textContent = editing ? '收起编辑' : '编辑信息';
    };
    document.getElementById('btn-cancel-info').onclick = () => document.getElementById('btn-edit-info').click();
    const saveStatus = async (v) => {
      try {
        await api('/api/books/' + id, { method: 'PUT', body: JSON.stringify({ read_status: v }) });
        const item = state.books.find(x => x.id == id); if (item) item.read_status = v;
        toast('状态已更新');
      } catch (e) { toast(e.message); }
    };
    document.getElementById('f-status').onchange = e => saveStatus(e.target.value);
    document.getElementById('f-book-status').onchange = async e => {
      const v = e.target.value;
      const item = state.books.find(x => x.id == id);
      try {
        await api('/api/books/' + id, { method: 'PUT', body: JSON.stringify({ book_status: v }) });
        if (item) { item.book_status = v; if (v === '完本') item.has_update = 0; }
        toast('书籍状态已更新');
      } catch (err) {
        try {
          // 旧后端还没重启时用 custom_tag 暂存，重启迁移会自动转成 book_status
          await api('/api/books/' + id, { method: 'PUT', body: JSON.stringify({ custom_tag: 'book_status:' + v }) });
          if (item) { item.book_status = v; item.custom_tag = 'book_status:' + v; if (v === '完本') item.has_update = 0; }
          toast('书籍状态已更新');
        } catch (e2) { toast(e2.message); }
      }
    };
    document.getElementById('btn-save-info').onclick = async () => {
      try {
        await api('/api/books/' + id, { method: 'PUT', body: JSON.stringify({
          name: document.getElementById('f-name').value,
          author: document.getElementById('f-author').value,
          kind: document.getElementById('f-kind').value,
          intro: document.getElementById('f-intro').value,
        })});
        toast('信息已保存'); viewBook(id);
      } catch (e) { toast(e.message); }
    };
    document.getElementById('btn-save-cover').onclick = async () => {
      const url = document.getElementById('f-cover').value.trim();
      try {
        if (/^https?:\/\//i.test(url)) {
          // 先下载成功再落库：以前先 PUT 地址再下载，下载一失败就只剩新地址、旧封面仍在，
          // 看起来就是「换了没效果」。download-cover 自己会写 cover_url 和 cover_local。
          toast('正在下载封面…');
          await api(`/api/books/${id}/download-cover`, { method: 'POST', body: JSON.stringify({ url }) });
          toast('封面已保存到本地');
        } else if (/^\/assets\//i.test(url)) {
          // 手动改回站内默认封面：必须同时清掉本地缓存图，否则页面仍显示旧图
          await api('/api/books/' + id, { method: 'PUT', body: JSON.stringify({ cover_url: url, cover_local: '' }) });
          toast('封面地址已保存');
        } else {
          await api('/api/books/' + id, { method: 'PUT', body: JSON.stringify({ cover_url: url }) });
          toast('封面地址已保存（非 http 地址不会下载）');
        }
        viewBook(id);
      } catch (e) { toast(e.message); }
    };
    // 找封面 / 找简介拆成两个入口：共用一个流式搜索，但各自只显示自己的结果
    const openFinder = (mode) => {
      const box = document.getElementById(mode === 'cover' ? 'cover-find-result' : 'intro-find-result');
      if (box._es) { box._es.close(); box._es = null; }
      let es = null, done = false, searched = 0;
      const covers = [], intros = [];
      // 加载失败或宽高比不像封面的图直接整卡移除，不留一排点不动的空按钮
      const badCover = new Set();
      let renderTimer = 0;
      const render = () => {
        const list = covers.filter(c => !badCover.has(c.url));
        const count = mode === 'cover' ? list.length : intros.length;
        const noun = mode === 'cover' ? '张可用封面' : '条简介';
        box.innerHTML = `<div class="hint" style="margin:8px 0 6px">${done
          ? `已查找 ${searched} 个来源，找到 ${count} ${noun}`
          : `正在查找，已找到 ${count} ${noun}，可边找边选`}</div>
          ${mode === 'cover' && list.length ? `<div class="cover-picks">${list.map((c, i) => `
            <div class="cover-pick" data-url="${esc(c.url)}"><img src="${esc(remoteCover(c.url))}" alt=""
              loading="lazy"><span>${esc(c.source || '网络')}</span>
              <button class="btn btn-sm" data-cover="${i}">设为封面</button></div>`).join('')}</div>` : ''}
          ${mode === 'intro' && intros.length ? `<div class="intro-picks">${intros.map((x, i) => `
            <div class="intro-pick"><div class="intro-text">${esc(indentIntro(x.text))}</div>
              <div><span class="result-source">${esc(x.source || '网络')}</span>${x.tier === 'official' ? '<span class="result-official">正版渠道</span>' : ''}
              <button class="btn btn-sm" data-intro="${i}">采用简介</button></div></div>`).join('')}</div>` : ''}
          ${done ? '' : '<button class="btn btn-sm" id="nm-stop">停止查找</button>'}`;
        const stop = box.querySelector('#nm-stop');
        if (stop) stop.onclick = () => { es?.close(); done = true; render(); };
        box.querySelectorAll('.cover-pick').forEach(card => {
          const img = card.querySelector('img');
          const drop = () => { badCover.add(card.dataset.url); card.remove(); };
          const check = () => {
            const w = img.naturalWidth, h = img.naturalHeight;
            if (!w || !h || w < 80 || h < 100 || w / h > 1.15) drop();
          };
          img.onerror = drop;
          img.onload = check;
          if (img.complete) check();
        });
        box.querySelectorAll('[data-cover]').forEach(el => el.onclick = async () => {
          const c = list[Number(el.dataset.cover)];
          if (!c) return;
          el.disabled = true; el.textContent = '下载中';
          try {
            await api(`/api/books/${id}/download-cover`, {
              method: 'POST', body: JSON.stringify({ url: c.url, sourceUrl: c.sourceUrl || '' }),
            });
            toast('已设为封面并保存到本地'); es?.close(); viewBook(id);
          } catch (e) { toast(e.message); el.disabled = false; el.textContent = '设为封面'; }
        });
        box.querySelectorAll('[data-intro]').forEach(el => el.onclick = async () => {
          const x = intros[Number(el.dataset.intro)];
          try {
            await api('/api/books/' + id, { method: 'PUT', body: JSON.stringify({ intro: x.text }) });
            toast('简介已更新'); es?.close(); viewBook(id);
          } catch (e) { toast(e.message); }
        });
      };
      // 封面陆续校验完才推送，到达节奏零散；合并重绘，避免打断点击
      const schedule = () => {
        if (renderTimer) return;
        renderTimer = setTimeout(() => { renderTimer = 0; render(); }, 180);
      };
      render();
      es = new EventSource(`/api/books/${id}/cover-candidates/stream`);
      box._es = es;
      es.addEventListener('cover', e => {
        if (mode !== 'cover') return;
        const c = JSON.parse(e.data);
        if (covers.length >= 14 || covers.some(x => x.url === c.url)) return;
        // 正版源排前面，其余按来源可信度落位，避免好封面被杂图挤到最后
        const at = covers.findIndex(x => (x.score || 0) < (c.score || 0));
        if (at < 0) covers.push(c); else covers.splice(at, 0, c);
        schedule();
      });
      es.addEventListener('intro', e => {
        if (mode !== 'intro') return;
        const x = JSON.parse(e.data);
        if (intros.length < 10 && !intros.some(y => y.text === x.text)) { intros.push(x); schedule(); }
      });
      const finish = (e) => {
        if (e?.data) { try { searched = JSON.parse(e.data).searched || 0; } catch {} }
        done = true; es?.close(); box._es = null; render();
      };
      es.addEventListener('done', finish);
      es.onerror = () => finish();
    };
    document.getElementById('btn-find-cover').onclick = () => openFinder('cover');
    document.querySelectorAll('.btn-find-intro').forEach(b => b.onclick = () => openFinder('intro'));
    document.getElementById('btn-refresh-info').onclick = async () => {
      toast('正在从书源获取信息…');
      try {
        const r = await api(`/api/books/${id}/refresh-info`, { method: 'POST', body: '{}' });
        const changed = [r.introUpdated && '简介', r.coverUpdated && '封面', r.status === '完本' && '状态已判定完本'].filter(Boolean);
        toast(changed.length ? `已更新${changed.join(' / ')}` : '现有信息正常，已保留');
        viewBook(id);
      } catch (e) { toast(e.message); }
    };
    // 单独重判一次完本/追更：书源的连载体标记常年不更新，目录末尾信号更准
    const statusAutoBtn = document.getElementById('btn-status-auto');
    if (statusAutoBtn) statusAutoBtn.onclick = async () => {
      statusAutoBtn.disabled = true;
      try {
        const r = await api(`/api/books/${id}/status/refresh`, { method: 'POST', body: '{}' });
        toast(r.status
          ? `书源判定为「${r.status}」${r.status === '完本' ? '，已改为完本' : ''}`
          : '书源没给明确状态，先保持原样');
        viewBook(id);
      } catch (e) { toast(e.message); statusAutoBtn.disabled = false; }
    };
    document.getElementById('btn-read').onclick = () => openReader(id);
    document.getElementById('btn-cache-book').onclick = () => startCache(id, document.getElementById('detail-cache-bar'));
    renderCachePanel(id);
    document.getElementById('btn-switch').onclick = () => openSwitchModal(id, b.name);
    document.getElementById('btn-fetch').onclick = async () => {
      toast('正在获取目录…');
      try { const r = await api(`/api/books/${id}/chapters/fetch`, { method: 'POST' }); invalidateChapters(id); toast(`获取 ${r.count} 章${r.fallback ? '（已自动换到可读源）' : ''}`); viewBook(id); }
      catch (e) { toast(e.message); }
    };
    const repairBtn = document.getElementById('btn-repair');
    if (repairBtn) repairBtn.onclick = async () => {
      toast('正在修复阅读（可能需要十几秒）…');
      try { const r = await api(`/api/books/${id}/repair`, { method: 'POST', body: '{}' }); invalidateChapters(id); toast(`已修复：${r.count} 章${r.fallback ? '（已换到「' + r.source + '」）' : ''}`); viewBook(id); }
      catch (e) { toast(e.message); }
    };
    const deepBtn = document.getElementById('btn-deep-repair');
    if (deepBtn) deepBtn.onclick = async () => {
      if (!await askConfirm('将按书名重新找一个能正常阅读的书源，整本换成该源的目录与正文；站内手改的章节会一并丢弃（不可恢复）。继续？')) return;
      toast('正在深度换源（可能需要十几秒）…');
      try {
        const r = await api(`/api/books/${id}/deep-repair`, { method: 'POST', body: '{}' });
        invalidateChapters(id);
        toast(`已切换到「${r.source}」，抓到 ${r.count} 章`); viewBook(id);
      } catch (e) { toast(e.message); }
    };
    document.getElementById('btn-delete').onclick = async () => {
      if (!await askConfirm('确定删除这本书？正文修改也会一并删除。', { danger: true })) return;
      // 只要这本书在本地书库留有 TXT，就再确认一次：别让一次误点丢掉用户自己的小说文件
      let removable = [];
      try { removable = (await api('/api/books/' + id + '/local-file')).removable || []; } catch {}
      if (removable.length && !await askConfirm(
        '这本书还关联本地 TXT，删除时会一并删除以下文件；文件不可恢复，请再次确认。',
        { danger: true, okText: '确认删除文件', title: '删除本地文件', detail: removable.join('\n') })) return;
      try {
        const r = await api('/api/books/' + id, { method: 'DELETE' });
        toast(r.removedFiles?.length ? '已删除书籍及本地文件' : '已删除');
        navigate('/shelf');
      } catch (e) { toast(e.message); }
    };
    loadLocalActions(id);
    if (state.editBookId === String(id)) { state.editBookId = ''; document.getElementById('btn-edit-info').click(); }
    if (state.autoSwitch) { state.autoSwitch = false; openSwitchModal(id, b.name); }
  } catch (e) { toast(e.message); navigate('/shelf'); }
}

// ---------- 一键换源弹窗（详情页与阅读页共用） ----------
function openSwitchModal(bookId, bookName, onSwitched) {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `<div class="modal modal-wide" role="dialog" aria-modal="true">
    <div class="modal-head"><h3>一键换源</h3><button class="modal-x" id="sw-x" type="button" title="关闭">×</button></div>
    <div class="hint">默认只显示书名完全一致、且作者一致的候选；同名不同作者 / 同人 / 续作不会混进来。换源会用新书的目录和正文整体替换，站内手改的章节会被一并丢弃；本地书例外，本地正文会保留，磁盘上的原 TXT/EPUB 也不改。</div>
    <div class="field"><label>书名</label><input class="input" id="sw-q" value="${esc(bookName)}"></div>
    <div class="sw-filters">
      <label class="sw-exact"><input type="checkbox" id="sw-exact" checked><span>只显示完全同名（推荐）</span></label>
      <label class="sw-exact" id="sw-author-row" style="display:none"><input type="checkbox" id="sw-author" checked><span>同时匹配作者</span></label>
    </div>
    <div class="sw-bar">
      <button class="btn btn-primary" id="sw-search">搜索候选</button>
      <button class="btn" id="sw-local">检索本地书仓</button>
      <button class="btn" id="sw-stop" style="display:none">停止</button>
      <span id="sw-status" class="status-line" style="padding:0"></span>
    </div>
    <div id="sw-local-list"></div>
    <div id="sw-list" class="candidate-list"></div>
    <div class="modal-foot"><button class="btn" id="sw-cancel">关闭</button></div>
  </div>`;
  document.body.appendChild(mask);
  let es = null;
  let bookLocal = false;
  let bookAuthor = '';
  let editedCount = 0;
  const normName = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  const close = () => {
    es?.close(); es = null;
    document.removeEventListener('keydown', onKey);
    mask.remove();
  };
  const onKey = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  // 弹窗可能比屏幕高，底部「关闭」要滚到底才看得见，所以点遮罩 / Esc / 右上角 × 都能退出
  mask.onclick = e => { if (e.target === mask) close(); };
  mask.querySelector('#sw-x').onclick = close;
  api('/api/books/' + bookId).then(b => {
    bookLocal = Boolean(b.local);
    bookAuthor = String(b.author || '').trim();
    // 有作者才显示「同时匹配作者」，否则只按书名卡
    const row = mask.querySelector('#sw-author-row');
    if (row && bookAuthor) row.style.display = '';
  }).catch(() => {});
  // 在线书换源会丢弃站内手改：先数一下有几章，确认框里说清楚
  api('/api/books/' + bookId + '/chapters')
    .then(list => { editedCount = list.filter(c => c.edited).length; })
    .catch(() => {});
  const switchLocal = async (path) => {
    es?.close();
    const btn = mask.querySelector('#sw-local');
    btn.disabled = true; btn.textContent = '替换中…';
    try {
      const r = await api(`/api/books/${bookId}/switch-local`, { method: 'POST', body: JSON.stringify({ path }) });
      close();
      toast(`已替换为本地书《${r.name}》，共 ${r.chapters} 章`);
      if (onSwitched) onSwitched(r); else viewBook(bookId);
    } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = '检索本地书仓'; }
  };
  // 用书仓候选文件做「保进度」同步：只更新章节正文/目录，保留阅读进度、书签与手改，不动书名封面绑定
  const syncLocal = async (path, btn) => {
    if (!await askConfirm(
      '将用这本本地 TXT 同步章节：按目录对齐更新正文，保留阅读进度、书签和站内手改；书名 / 封面 / 简介不变。继续？',
      { okText: '开始同步' })) return;
    es?.close();
    const oldText = btn.textContent;
    btn.disabled = true; btn.textContent = '同步中…';
    try {
      const r = await api(`/api/books/${bookId}/sync-from-local`, { method: 'POST', body: JSON.stringify({ path }) });
      close();
      const bits = [`共 ${r.chapters} 章`];
      if (r.changed) bits.push(`更新 ${r.changed} 章`);
      if (r.added) bits.push(`新增 ${r.added} 章`);
      if (r.removed) bits.push(`原文件已删 ${r.removed} 章`);
      if (r.kept) bits.push(`保留手改 ${r.kept} 章`);
      toast('已从本地书仓同步：' + bits.join('，'));
      invalidateChapters(bookId);
      if (onSwitched) onSwitched(r); else viewBook(bookId);
    } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = oldText; }
  };
  const renderLocal = (list, q, similar) => {
    const box = mask.querySelector('#sw-local-list');
    if (!list.length) {
      const authorOn = Boolean(bookAuthor) && mask.querySelector('#sw-author')?.checked;
      box.innerHTML = `<div class="hint" style="margin:10px 0 4px">本地书仓没有与「${esc(q)}」完全同名${authorOn ? '、同作者' : ''}的 TXT。
        <button class="btn btn-sm" id="sw-local-near" style="margin-left:8px">查找相似书名</button>
        ${authorOn ? '<button class="btn btn-sm" id="sw-local-noauthor" style="margin-left:6px">不限作者</button>' : ''}</div>`;
      box.querySelector('#sw-local-near').onclick = () => searchLocal(false);
      const noAuthor = box.querySelector('#sw-local-noauthor');
      if (noAuthor) noAuthor.onclick = () => { mask.querySelector('#sw-author').checked = false; searchLocal(true); };
      return;
    }
    const key = normName(q);
    box.innerHTML = `<div class="hint" style="margin:10px 0 4px">本地书仓找到 ${list.length} 本${similar ? '（含相似书名，注意区分同人 / 续作）' : '同名书'}。「同步」只更新章节正文（保留进度与手改），「替换」用本地 TXT 整体换书</div>
      ${list.map((f, i) => `<div class="candidate-item local-candidate">
        <div class="candidate-body"><div><b>${esc(f.name)}</b> <span class="tag">本地书仓</span>${normName(f.name) === key ? '' : '<span class="tag tag-similar">相似</span>'}</div>
          <div class="result-author">${esc(f.author || '未知作者')} · ${(f.size / 1024 / 1024).toFixed(1)} MB</div></div>
        <div class="candidate-actions">
          <button class="btn btn-sm" data-sync="${i}">同步</button>
          <button class="btn btn-sm btn-primary" data-local="${i}">替换</button>
        </div></div>`).join('')}`;
    box.querySelectorAll('[data-local]').forEach(el => el.onclick = () => switchLocal(list[Number(el.dataset.local)].path));
    box.querySelectorAll('[data-sync]').forEach(el => el.onclick = () => syncLocal(list[Number(el.dataset.sync)].path, el));
  };
  const searchLocal = async (exact = true) => {
    const keyword = mask.querySelector('#sw-q').value.trim() || bookName;
    const box = mask.querySelector('#sw-local-list');
    box.innerHTML = '<div class="hint">检索本地书仓中…</div>';
    const useAuthor = exact && bookAuthor && mask.querySelector('#sw-author').checked;
    try {
      const d = await api('/api/local-library/match?q=' + encodeURIComponent(keyword)
        + (exact ? '' : '&exact=0')
        + (useAuthor ? '&author=' + encodeURIComponent(bookAuthor) : ''));
      renderLocal(d.matches, keyword, !exact);
    } catch (e) { box.textContent = '检索失败：' + e.message; }
  };
  mask.querySelector('#sw-cancel').onclick = close;
  mask.querySelector('#sw-local').onclick = () => searchLocal(true);
  // 打开即自动检索：本地书仓有同名书时，用户可直接替换，无需先搜在线源
  searchLocal(true);
  const runSearch = (exact, opts = {}) => {
    const keyword = mask.querySelector('#sw-q').value.trim();
    if (!keyword) return toast('请输入书名');
    const list = mask.querySelector('#sw-list');
    const status = mask.querySelector('#sw-status');
    list.innerHTML = '<div class="loading" style="padding:30px">搜索中…</div>';
    status.textContent = '';
    mask.querySelector('#sw-stop').style.display = '';
    es?.close();
    let hits = 0;
    const key = normName(keyword);
    const useAuthor = exact && Boolean(bookAuthor) && mask.querySelector('#sw-author').checked && opts.noAuthor !== true;
    const params = new URLSearchParams({ q: keyword, exact: exact ? '1' : '0' });
    if (useAuthor) params.set('author', bookAuthor);
    es = new EventSource(`/api/books/${bookId}/candidates?${params}`);
    es.addEventListener('meta', e => {
      const m = JSON.parse(e.data);
      status.textContent = `共 ${m.total} 个书源${exact ? ' · 只看同名' : ' · 含相似书名'}${m.author ? ' + 作者' : ''}`;
      list.innerHTML = '';
    });
    es.addEventListener('result', e => {
      const d = JSON.parse(e.data);
      d.books.forEach(b => {
        hits++;
        const el = document.createElement('div');
        el.className = 'candidate-item';
        const latency = d.source.latency || d.source.last_ms;
        const similar = !exact && normName(b.name) !== key;
        el.innerHTML = `<div class="candidate-body">
            <div><b>${esc(b.name)}</b> ${similar ? '<span class="tag tag-similar">相似</span>' : ''} <span class="result-source">${esc(d.source.name)} ${latency ? '· ' + latency + 'ms' : ''}</span></div>
            <div class="result-author">${esc(b.author || '')} ${esc(b.kind || '')}${b.latestChapter ? ' · 最新:' + esc(String(b.latestChapter).slice(0, 20)) : ''}</div>
          </div><button class="btn btn-sm btn-primary">切换</button>`;
        el.querySelector('button').onclick = async (ev) => {
          // 换源是整本替换：本地书保留本地正文，在线书连手改一起换新，说清楚再动手
          if (bookLocal) {
            if (!await askConfirm(
              '这本书现在是本地书。换为在线源后，目录按新书源重建，本地已有的章节正文保留；磁盘上的原 TXT/EPUB 不会被修改或删除，随时可用「检索本地书仓」换回。继续？',
              { okText: '换成在线源' })) return;
          } else if (editedCount > 0) {
            if (!await askConfirm(
              `本书有 ${editedCount} 章是站内手改过的，换源后会一并丢弃、改用新书源原文（不可恢复）。继续？`,
              { okText: '丢弃手改并换源' })) return;
          }
          ev.target.disabled = true; ev.target.textContent = '切换中';
          try {
            const r = await api(`/api/books/${bookId}/switch-source`, { method: 'POST', body: JSON.stringify({
              sourceId: d.source.id, bookUrl: b.bookUrl, origin: b.origin, originName: b.originName,
              coverUrl: b.coverUrl, kind: b.kind, intro: b.intro, author: b.author,
            })});
            close();
            const notes = [
              r.kept ? `保留 ${r.kept} 章本地正文` : '',
              r.dropped ? `已丢弃 ${r.dropped} 章手改` : '',
              r.fromLocal ? '原文件未改动' : '',
            ].filter(Boolean).join('，');
            toast(r.fallback
              ? `该源不可用，已自动切换到「${r.source}」，抓到 ${r.count} 章`
              : `已换源，抓到 ${r.count} 章${notes ? `（${notes}）` : ''}`);
            invalidateChapters(bookId);
            if (onSwitched) onSwitched(r); else viewBook(bookId);
          } catch (err) { toast(err.message); ev.target.disabled = false; ev.target.textContent = '切换'; }
        };
        list.appendChild(el);
      });
    });
    es.addEventListener('progress', e => {
      const d = JSON.parse(e.data); status.textContent = `已完成 ${d.done}/${d.total}`;
    });
    es.addEventListener('done', () => {
      mask.querySelector('#sw-stop').style.display = 'none'; es.close();
      if (hits) { status.textContent = `共找到 ${hits} 个${exact ? '同名' : ''}候选`; return; }
      status.textContent = exact ? '没有符合条件的候选' : '没有找到候选';
      if (exact) {
        list.innerHTML = `<div class="hint" style="padding:8px 0">没有与「${esc(keyword)}」完全同名${useAuthor ? '、同作者' : ''}的候选。
          ${useAuthor ? '<button class="btn btn-sm" id="sw-noauthor" style="margin-left:8px">不限作者再搜</button>' : ''}
          <button class="btn btn-sm" id="sw-near" style="margin-left:6px">查看相似书名</button></div>`;
        const noAuthor = list.querySelector('#sw-noauthor');
        if (noAuthor) noAuthor.onclick = () => { mask.querySelector('#sw-author').checked = false; runSearch(true, { noAuthor: true }); };
        list.querySelector('#sw-near').onclick = () => { mask.querySelector('#sw-exact').checked = false; runSearch(false); };
      }
    });
    es.onerror = () => {
      status.textContent = '连接中断'; mask.querySelector('#sw-stop').style.display = 'none'; es.close();
    };
  };
  mask.querySelector('#sw-search').onclick = () => runSearch(mask.querySelector('#sw-exact').checked);
  mask.querySelector('#sw-stop').onclick = () => {
    es?.close(); mask.querySelector('#sw-stop').style.display = 'none';
    mask.querySelector('#sw-status').textContent = '已停止';
  };
}

// ---------- 阅读器 ----------
let keyHandler = null;
// 当前阅读页的翻页动作，供全局常驻的侧键监听调用（不随页面渲染注册/移除）
let readerTurn = null;
let scrollHandler = null;
let readerRO = null;
let progressTimer = 0;
let zoneHandler = null;
// 章内分页控制器（仅 App 壳内默认启用）；换章/离开阅读页时随 clearKeyHandler 销毁
let flipPager = null;
// 正在录制的翻页快捷键：{ which, btn }，录制期间吞掉一切按键/侧键，避免边录边翻页
let recordingShortcut = null;
// 手机沉浸（隐藏工具栏）状态：翻章后沿用，不用每次重新点一次收回
let readerZen = false;
function clearKeyHandler() {
  if (keyHandler) { window.removeEventListener('keydown', keyHandler); keyHandler = null; }
  if (recordingShortcut) { recordingShortcut.btn.textContent = shortcutLabel(readShortcuts()[recordingShortcut.which]); recordingShortcut = null; }
  if (scrollHandler) { window.removeEventListener('scroll', scrollHandler); scrollHandler = null; }
  if (readerRO) { readerRO.disconnect(); readerRO = null; }
  if (progressTimer) { clearTimeout(progressTimer); progressTimer = 0; }
  if (zoneHandler) { document.removeEventListener('click', zoneHandler); zoneHandler = null; }
  if (flipPager) { flipPager.destroy(); flipPager = null; }
}
function docRatio() {
  const h = document.documentElement;
  const max = h.scrollHeight - h.clientHeight;
  return max > 0 ? Math.min(1, Math.max(0, h.scrollTop / max)) : 0;
}

// 整书离线缓存：低并发抓取全部章节，完成后离线也能读
function startCache(bookId, bar) {
  if (!bar) return;
  if (bar.dataset.running === '1') return;
  bar.dataset.running = '1';
  let es = null, done = false;
  const render = (text, pct) => {
    bar.innerHTML = `<div class="cache-line"><span>${esc(text)}</span>
      ${done ? '' : '<button class="btn btn-sm" id="cache-stop">停止</button>'}</div>
      <div class="cache-track"><i style="width:${Math.max(2, Math.min(100, pct || 0))}%"></i></div>`;
    const stop = bar.querySelector('#cache-stop');
    if (stop) stop.onclick = () => { es?.close(); done = true; render('已停止缓存', pct); };
  };
  render('正在准备缓存…', 0);
  es = new EventSource(`/api/books/${bookId}/cache/stream`);
  es.addEventListener('progress', e => {
    const d = JSON.parse(e.data);
    const pct = d.total ? Math.round(d.done / d.total * 100) : 0;
    render(`已缓存 ${d.cached} 章${d.failed ? ` · ${d.failed} 章失败` : ''} · ${d.done}/${d.total}`, pct);
  });
  es.addEventListener('done', e => {
    const d = JSON.parse(e.data); done = true; es.close();
    bar.dataset.running = '0';
    const label = d.local ? '本地书正文已在本地' : `缓存完成：${d.cached} 章可离线阅读${d.failed ? `，${d.failed} 章失败` : ''}`;
    render(label + ' · 正在写入设备离线缓存…', 100);
    // 服务端缓存只解决「NAS 有正文」；设备端还要预热，手机断网才能直接读
    warmDeviceCache(bookId)
      .then(n => render(label + (n ? ` · 设备已离线就绪（${n} 章）` : ' · 当前浏览器不支持离线缓存'), 100))
      .catch(() => render(label + ' · 设备缓存失败，联网时仍可阅读', 100))
      .finally(() => renderCachePanel(bookId));
  });
  es.addEventListener('error', e => {
    let msg = '缓存中断'; try { msg = JSON.parse(e.data).message || msg; } catch {}
    done = true; es.close(); bar.dataset.running = '0'; render(msg, 0);
  });
  es.onerror = () => { if (!done) { done = true; es.close(); bar.dataset.running = '0'; render('缓存连接中断', 0); } };
}

// 设备离线缓存的账本：记下本书预热过哪些章节 URL，释放空间时才能精准删除
const OFFLINE_PREFIX = '/__ink_offline/book-';
// App 套壳（WKWebView）注入了 moyueTheme 消息通道；PWA 浏览器没有。
// 用它区分运行环境：App 内章节正文由原生本地代理落盘缓存，不走 Service Worker。
const inAppShell = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.moyueTheme);
// 新版套壳另有 moyueMenu 通道：顶栏右上角显示「更多」，由原生弹出刷新/服务器地址菜单。
const appMenuAvailable = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.moyueMenu);
async function offlineCache() {
  if (!('caches' in window)) return null;
  const keys = await caches.keys();
  // 正文缓存在固定名字的 inkreader-data-* 里，升级壳缓存不会把它清掉
  return caches.open(keys.find(k => k.startsWith('inkreader-data')) || 'inkreader-data-v1');
}
function offlineCachePath(u) {
  try { return new URL(u, location.origin).pathname; } catch { return u; }
}
async function writeOfflineManifest(bookId, urls) {
  const payload = JSON.stringify({ urls: urls.map(offlineCachePath), at: Date.now() });
  // App 套壳里章节由原生代理落盘，不进浏览器 Cache Storage；清单放 localStorage 才读得到。
  if (inAppShell) {
    try { localStorage.setItem(OFFLINE_PREFIX + bookId, payload); } catch {}
    return;
  }
  const cache = await offlineCache();
  if (!cache) return;
  await cache.put(OFFLINE_PREFIX + bookId, new Response(payload,
    { headers: { 'Content-Type': 'application/json' } }));
}
async function deviceCacheCount(bookId) {
  if (inAppShell) {
    // App 套壳：清单在 localStorage，章节正文由原生代理落盘；按清单章数显示。
    try {
      const s = localStorage.getItem(OFFLINE_PREFIX + bookId);
      const m = s ? JSON.parse(s) : null;
      return m?.urls?.length || 0;
    } catch { return 0; }
  }
  const cache = await offlineCache();
  if (!cache) return 0;
  const rec = await cache.match(OFFLINE_PREFIX + bookId);
  if (!rec) return 0;
  const m = await rec.json().catch(() => null);
  if (!m?.urls?.length) return 0;
  const keys = await cache.keys();
  const have = new Set(keys.map(r => offlineCachePath(r.url)));
  return m.urls.filter(u => have.has(u)).length;
}
async function clearDeviceBookCache(bookId) {
  if (inAppShell) {
    // App 套壳：章节缓存由原生代理管理，网页侧只能清掉清单记录；
    // 实际磁盘缓存随下次「清除本机离线缓存」或重装由原生处理。
    try {
      const s = localStorage.getItem(OFFLINE_PREFIX + bookId);
      const m = s ? JSON.parse(s) : null;
      localStorage.removeItem(OFFLINE_PREFIX + bookId);
      return m?.urls?.length || 0;
    } catch { return 0; }
  }
  const cache = await offlineCache();
  if (!cache) return 0;
  const rec = await cache.match(OFFLINE_PREFIX + bookId);
  const m = rec ? await rec.json().catch(() => null) : null;
  let n = 0;
  for (const u of (m?.urls || [])) { if (await cache.delete(u)) n++; }
  await cache.delete(OFFLINE_PREFIX + bookId);
  return n;
}
// 只清正文/书架/封面这类数据缓存，App Shell 保留，否则清完就彻底离线打不开
async function clearAllDeviceCache() {
  if (inAppShell) {
    // App 套壳：清单在 localStorage，逐本清掉；章节正文由原生代理按自身策略管理。
    let n = 0;
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(OFFLINE_PREFIX)) { localStorage.removeItem(k); n++; }
      }
    } catch {}
    return n;
  }
  const cache = await offlineCache();
  if (!cache) return 0;
  let n = 0;
  for (const req of await cache.keys()) {
    const p = offlineCachePath(req.url);
    if (p.startsWith('/__ink_offline/')) { await cache.delete(req); continue; }
    if (/^\/api\/(books|chapters|cover)(\/|$)/.test(p)) { if (await cache.delete(req)) n++; }
  }
  return n;
}

// 本机离线缓存计数（App 套壳按 localStorage 清单，PWA 按 Cache Storage），供设置页展示
async function deviceCacheTotal() {
  if (inAppShell) {
    let n = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith(OFFLINE_PREFIX)) continue;
        const m = JSON.parse(localStorage.getItem(k) || 'null');
        n += m?.urls?.length || 0;
      }
    } catch {}
    return n;
  }
  const cache = await offlineCache();
  if (!cache) return 0;
  return (await cache.keys()).filter(r => /^\/api\/(books|chapters|cover)(\/|$)/.test(offlineCachePath(r.url))).length;
}

// 把章节 JSON 逐章喂给 Service Worker 的 Cache Storage；低并发，避免占满手机内存
async function warmDeviceCache(bookId) {
  // App 套壳：原生本地代理会在 fetch 成功时自动把章节落盘缓存，不依赖 Service Worker；
  // PWA：章节靠 Service Worker 缓存，需要 controller 已接管。
  if (!inAppShell && !('caches' in window && navigator.serviceWorker?.controller)) return 0;
  const list = await api(`/api/books/${bookId}/chapters`);
  const urls = list.map(c => `/api/chapters/${c.id}`);
  let ok = 0;
  for (let i = 0; i < list.length; i += 4) {
    const batch = list.slice(i, i + 4);
    const rs = await Promise.all(batch.map(c =>
      fetch(`/api/chapters/${c.id}`).then(r => r.ok ? 1 : 0).catch(() => 0)));
    ok += rs.reduce((a, b) => a + b, 0);
  }
  // 全部跑完再记账：中途失败也不会留下对不上的 URL 列表
  if (ok) await writeOfflineManifest(bookId, urls);
  return ok;
}

function formatBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

// 详情页缓存占用条：标出 NAS / 本机各存了多少，并提供一键释放
async function renderCachePanel(bookId) {
  const bar = document.getElementById('detail-cache-bar');
  if (!bar || bar.dataset.running === '1') return;
  try {
    const s = await api(`/api/books/${bookId}/cache/status?t=${Date.now()}`);
    const dev = await deviceCacheCount(bookId);
    const canRelease = (!s.local && s.cached > 0) || dev > 0;
    const bits = [];
    if (s.local) {
      bits.push(dev ? `本机 ${dev} 章已离线就绪` : '本地书 · 尚未缓存到本机');
    } else {
      bits.push(`NAS 已缓存 ${s.cached}/${s.total} 章${s.bytes ? ` · ${formatBytes(s.bytes)}` : ''}`);
      if (dev) bits.push(`本机 ${dev} 章`);
    }
    bar.innerHTML = `<div class="cache-line"><span>${esc(bits.join(' · '))}</span>
      ${canRelease ? '<button class="btn btn-sm" id="cache-release">释放离线缓存</button>' : ''}</div>`;
    const btn = bar.querySelector('#cache-release');
    if (!btn) return;
    btn.onclick = async () => {
      const yes = await askConfirm('将释放本书的离线正文缓存：NAS 上已抓取的章节正文与本机离线缓存都会清掉，你手动编辑过的章节会保留。释放后离线无法阅读本书，重新联网可以再次缓存。', { danger: true });
      if (!yes) return;
      btn.disabled = true;
      let nas = 0, phone = 0;
      try { if (!s.local) nas = (await api(`/api/books/${bookId}/cache/clear`, { method: 'POST', body: '{}' })).cleared; }
      catch (e) { toast(e.message); }
      try { phone = await clearDeviceBookCache(bookId); } catch {}
      const parts = [];
      if (nas) parts.push(`${nas} 章 NAS 缓存`);
      if (phone) parts.push(`${phone} 章本机缓存`);
      toast(parts.length ? `已释放 ${parts.join('、')}` : '没有可释放的缓存');
      renderCachePanel(bookId);
    };
  } catch { /* 页面已切走，忽略 */ }
}

// 阅读页工具图标（线性、1.6px 描边，跟界面同一套气质）
const TOOL_ICONS = {
  back: '<path d="M10 5.6C8.6 4.5 6.6 4.1 4 4.1v11c2.6 0 4.6.4 6 1.5 1.4-1.1 3.4-1.5 6-1.5v-11c-2.6 0-4.6.4-6 1.5z"/><path d="M10 5.6v11"/>',
  toc: '<path d="M8.6 5.5h7.8M8.6 10h7.8M8.6 14.5h7.8"/><path d="M4.4 5.5h.01M4.4 10h.01M4.4 14.5h.01"/>',
  prev: '<path d="M5.5 12.4L10 7.9l4.5 4.5"/>',
  next: '<path d="M5.5 7.9L10 12.4l4.5-4.5"/>',
  source: '<path d="M4.3 8.8a5.8 5.8 0 0 1 9.9-2.2"/><path d="M14.6 3.6v3.1h-3.1"/><path d="M15.7 11.2a5.8 5.8 0 0 1-9.9 2.2"/><path d="M5.4 16.4v-3.1h3.1"/>',
  cache: '<path d="M10 3.5v8.3"/><path d="M6.6 8.7L10 12.1l3.4-3.4"/><path d="M4 15.6h12"/>',
  layout: '<path d="M3.6 6.6h8.2M15.4 6.6h1.8M3.6 13.4h1.8M9.4 13.4h7.8"/><circle cx="13.4" cy="6.6" r="1.7"/><circle cx="7.4" cy="13.4" r="1.7"/>',
  edit: '<path d="M13.1 3.4l3.5 3.5L7 16.5l-4 .5.5-4z"/>',
  bookmark: '<path d="M6.2 3.6h7.6a.9.9 0 0 1 .9.9v11.9l-4.7-3.1-4.7 3.1V4.5a.9.9 0 0 1 .9-.9z"/>',
  join: '<path d="M10 4.3v10.2M4.9 9.4h10.2"/>',
};
function toolBtn(act, label, extra) {
  return `<button class="tool-btn${extra ? ' ' + extra : ''}" data-act="${act}" title="${label}" aria-label="${label}">
      <svg class="ti" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"
        stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TOOL_ICONS[act] || ''}</svg>
      <span class="tl">${label}</span>
    </button>`;
}

async function viewReader(bookId, chapterId) {
  const myToken = ++readerToken;
  clearKeyHandler();
  try {
    // 目录走缓存：同一本书翻章时不再重复拉取/解析整本目录
    let chapters = chaptersCache.get(String(bookId));
    // 快照三态校验：缓存里若有结构损坏的目录（空数组/元素缺 id、title），当没缓存重新拉，
    // 否则 chapters[idx].id 会读到 undefined 抛错、整屏崩，且 reader 非空会让修复逻辑跳过。
    if (chapters && !isRestorableChapters(chapters)) { chaptersCache.delete(String(bookId)); chapters = null; }
    // 章节 id 会因为换源、从原文件同步而整份重建（旧链接、旧标签页、旧书签都会指空），
    // 这时不能把「章节不存在」直接甩给用户，下面按服务端进度/章节标题重新定位一次。
    const tasks = [
      api('/api/books/' + bookId),
      api('/api/chapters/' + chapterId).then(c => c, () => null),
    ];
    if (!chapters) tasks.push(api(`/api/books/${bookId}/chapters`).then(list => {
      chaptersCache.set(String(bookId), list);
      return list;
    }));
    const results = await Promise.all(tasks);
    // 过期渲染直接丢弃：连点翻章时旧请求后返回也不能覆盖当前章
    if (myToken !== readerToken) return;
    const b = results[0], chapter = results[1];
    if (!chapters) chapters = results[2];
    if (!chapter) {
      chaptersCache.delete(String(bookId));
      const list = await api(`/api/books/${bookId}/chapters`).catch(() => []);
      if (myToken !== readerToken) return;
      if (!isRestorableChapters(list)) { toast('目录为空，正在恢复…'); openReader(bookId); return; }
      chaptersCache.set(String(bookId), list);
      let at = list.findIndex(c => c.title && c.title === b.dur_chapter_title);
      if (at < 0) at = Math.min(Math.max(0, Number(b.dur_chapter_index) || 0), list.length - 1);
      toast('目录已更新，已跳到上次读到的位置');
      navigateRead(`/read/${bookId}/${list[at].id}`);
      return;
    }
    let editing = false;
    let preview = null;
    try {
      const p = JSON.parse(sessionStorage.getItem('ink-preview') || 'null');
      if (p && String(p.id) === String(bookId)) preview = p;
    } catch {}
    activePreview = preview;
    setPageTitle(`${b.name} · ${chapter.title || ''}`.replace(/ · $/, ''));
    const chapterText = displayChapter(chapter);
    const idx = chapters.findIndex(c => c.id == chapterId);
    // 点在卷标题章上（没正文）：换成紧随其后的可读章节，用 replaceState 不压历史栈。
    // 有正文的卷标题章（极少数书源会这么给）保持原样，照常阅读。
    if (idx >= 0 && isVolumeHead(chapter) && !chapterText.trim()) {
      const nextIdx = nextReadableIdx(chapters, idx);
      if (nextIdx !== -1) { navigateRead(`/read/${bookId}/${chapters[nextIdx].id}`); return; }
      const prevIdx = prevReadableIdx(chapters, idx);
      if (prevIdx !== -1) { navigateRead(`/read/${bookId}/${chapters[prevIdx].id}`); return; }
    }
    // 紧挨在当前章前面的卷标题，作为小标题并到正文顶部
    const volumeHeads = [];
    for (let i = idx - 1; i >= 0 && isVolumeHead(chapters[i]); i--) volumeHeads.unshift(chapters[i].title);
    // 计数只算能读的章：卷标题不占章节号，否则「第1章」会显示成 2 / 1813
    let readableTotal = 0, readablePos = 0;
    for (let i = 0; i < chapters.length; i++) {
      if (isVolumeHead(chapters[i])) continue;
      readableTotal++;
      if (i <= idx) readablePos++;
    }
    const layout = readLayout();
    const posKey = `ink-pos-${bookId}-${chapterId}`;
    // 跨设备以服务端进度为准：本地账本只在「比服务端更新」时胜出，避免旧 sessionStorage 把新位置压回 0。
    // 服务端位置只属于进度所在章，点目录看别的章不能套用。
    const serverPos = idx === Number(b.dur_chapter_index) ? Number(b.dur_chapter_pos || 0) / 1000 : 0;
    const serverTs = Number(b.progress_at || 0);
    let localRec = null;
    try { localRec = JSON.parse(sessionStorage.getItem(posKey) || 'null'); } catch {}
    const localRatio = typeof localRec === 'object' && localRec ? Number(localRec.r) || 0 : Number(localRec) || 0;
    const localTs = typeof localRec === 'object' && localRec ? Number(localRec.ts) || 0 : 0;
    let readingRatio = localTs > serverTs ? localRatio : (serverPos || localRatio);
    // 书签跳转优先于「继续阅读」进度：消费一次性位置后清掉，避免下次翻章复用。
    if (pendingBookmarkPos && String(pendingBookmarkPos.chapterId) === String(chapterId)) {
      readingRatio = pendingBookmarkPos.ratio;
      pendingBookmarkPos = null;
    }
    // 桌面：按钮竖排分列左右空白区；手机：工具栏收到标题栏下方，默认收起，点正文中部显示
    const backLabel = preview ? '返回' : '书架';
    const sideLeft = preview
      ? toolBtn('prev', '上一章')
      : [toolBtn('prev', '上一章'), toolBtn('cache', '缓存'), toolBtn('source', '换源'), toolBtn('bookmark', '书签', 'act-bookmark')].join('');
    const sideRight = preview
      ? [toolBtn('next', '下一章'), toolBtn('layout', '设置'), toolBtn('toc', '目录'), toolBtn('join', '加入书架', 'tool-primary')].join('')
      : [toolBtn('next', '下一章'), toolBtn('layout', '设置'), toolBtn('toc', '目录'), toolBtn('edit', '编辑')].join('');
    // 手机横排：返回键收到标题栏左上角，这一行只放功能（书签 / 编辑 / 换源 / 缓存 / 排版 / 目录）
    const mobileBar = preview
      ? [toolBtn('toc', '目录'), toolBtn('layout', '设置'), toolBtn('join', '加入书架', 'tool-primary')].join('')
      : [toolBtn('bookmark', '书签', 'act-bookmark'), toolBtn('edit', '编辑'), toolBtn('source', '换源'),
         toolBtn('cache', '缓存'), toolBtn('layout', '设置'), toolBtn('toc', '目录')].join('');
    shell(`<div class="reader">
      <div class="reader-top">
      <div class="reader-head">
        <button class="reader-back" data-act="back" title="${backLabel}" aria-label="${backLabel}">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 5L6.5 10l5 5"/></svg>
        </button>
        <div class="reader-heading">
          <div class="reader-book">${esc(b.name)}</div>
          <div class="reader-title">${esc(chapter.title)}</div>
        </div>
        <div class="reader-head-side">
          <span class="reader-count">${readablePos} / ${readableTotal} 章 · ${bookPercent(readablePos, readableTotal)}</span>
          ${preview ? '<span class="reader-source">试读 · ' + esc(b.source_name || '本地书籍') + '</span>' : ''}
        </div>
      </div>
      <div class="reader-toolbar" id="reader-toolbar">${mobileBar}</div>
      <div class="cache-bar" id="cache-bar"></div>
      <div class="layout-panel" id="layout-panel">
        <div class="lp-group">
          <div class="lp-group-title">主题</div>
          <div class="lp-themes">
            ${[['light', '宣纸'], ['paper', '羊皮'], ['green', '护眼'], ['ink', '夜间']].map(([v, t]) =>
              `<button class="lp-theme ${state.theme === v ? 'on' : ''}" data-pick="${v}">${t}</button>`).join('')}
          </div>
        </div>
        <div class="lp-group">
          <div class="lp-group-title">排版<span class="lp-group-hint">一键套用</span></div>
          <div class="lp-row"><label>字号</label><input type="range" id="lp-font" min="14" max="30" step="1" value="${layout.font}"></div>
          <div class="lp-row"><label>行距</label><input type="range" id="lp-line" min="1.5" max="2.6" step="0.05" value="${layout.line}"></div>
          <div class="lp-row"><label>字距</label><input type="range" id="lp-space" min="0" max="0.12" step="0.005" value="${layout.space}"></div>
          <div class="lp-row lp-width-row"><label>页宽</label><input type="range" id="lp-width" min="600" max="1100" step="20" value="${layout.width}"></div>
          <div class="lp-presets"><button class="btn btn-sm" data-preset="compact">紧凑</button>
            <button class="btn btn-sm" data-preset="normal">标准</button>
            <button class="btn btn-sm" data-preset="loose">疏朗</button></div>
        </div>
        <div class="lp-group">
          <div class="lp-group-title">翻页</div>
          <div class="lp-flip-opts">
            <button class="btn btn-sm lp-flip ${flipEnabled() ? 'on' : ''}" data-flip="on">翻书</button>
            <button class="btn btn-sm lp-flip ${flipEnabled() ? '' : 'on'}" data-flip="off">滚动</button>
          </div>
        </div>
        ${isPhone() ? '' : `<div class="lp-group lp-shortcuts">
          <div class="lp-group-title">翻页快捷键</div>
          <div class="lp-row"><label>上一页</label><button class="btn btn-sm lp-key" data-shortcut="prev">${shortcutLabel(readShortcuts().prev)}</button></div>
          <div class="lp-row"><label>下一页</label><button class="btn btn-sm lp-key" data-shortcut="next">${shortcutLabel(readShortcuts().next)}</button></div>
        </div>`}
      </div>
      <div class="reader-panel" id="bm-panel">
        <div class="bm-head"><b>书签</b><button class="btn btn-sm" id="bm-add">收藏此处</button></div>
        <div class="bm-list" id="bm-list"></div>
      </div>
      </div>
      <div class="reader-sides">
        <div class="reader-side side-left">${sideLeft}</div>
        <div class="reader-side side-right">${sideRight}</div>
      </div>
      <div id="viewer"><div class="reader-content" id="content">${volumeHeads.map(t => `<div class="reader-volume">${esc(t)}</div>`).join('')}${renderBody(chapterText)}</div></div>
      <div class="reader-foot" id="reader-foot" hidden></div>
    </div>
    <div class="chapter-drawer" id="drawer">
      <div class="drawer-head">
        <b>目录</b>
        <span class="drawer-tools">
          <button class="btn btn-sm" id="btn-drawer-order" data-order="${tocOrder}">${tocOrder === 1 ? '正序' : '倒序'}</button>
          ${preview ? '' : '<button class="btn btn-sm" id="btn-drawer-manage">管理</button>'}
          <button class="btn btn-sm" id="btn-close-drawer">✕</button>
        </span>
      </div>
      <div class="drawer-search">
        <input class="input" id="drawer-q" type="search" placeholder="搜索章节标题…" autocomplete="off">
        <span class="drawer-q-count" id="drawer-q-count"></span>
      </div>
      <div class="drawer-list" id="drawer-list"></div>
      <div class="drawer-bulk" id="drawer-bulk">
        <span class="bulk-count">已选 0 章</span>
        <button class="btn btn-sm" id="btn-bulk-cancel">取消</button>
        <button class="btn btn-sm btn-danger" id="btn-bulk-delete">删除选中</button>
      </div>
    </div>`, 'read');

    // 此时 DOM 已经是新章：没有阅读位置记录就直接停在章首。
    // 放在 shell 之后，是为了让「回章首」发生在新章上，而不是先让旧章跳顶。
    if (!readingRatio) window.scrollTo(0, 0);

    const ts = () => Date.now();
    // 章内翻页后沿用沉浸状态：touch 翻页时已经收回工具栏，新章不应再弹回来
    const readerWrap = app.querySelector('.reader');
    if (readerWrap && readerZen) readerWrap.classList.add('zen');
    const saveProgress = (pos) => pushProgress(bookId, {
      chapter_index: idx, chapter_title: chapter.title,
      ...(pos === undefined ? {} : { pos: Math.round(pos * 1000) }), ts: ts(),
    });
    // 正文排版/字体加载会改文档高度，按「比例」而不是固定像素恢复；多帧兜底防 iOS 回弹。
    const restoreScroll = (ratio) => {
      // 分页模式下由翻页控制器定位到对应页，不走 document 滚动
      if (flipPager) { flipPager.syncFromRatio(ratio); return; }
      const h = document.documentElement;
      const max = h.scrollHeight - h.clientHeight;
      if (max > 0) window.scrollTo(0, Math.round(ratio * max));
    };
    if (readingRatio > 0) {
      const initial = readingRatio;
      requestAnimationFrame(() => {
        restoreScroll(initial);
        requestAnimationFrame(() => restoreScroll(initial));
      });
      setTimeout(() => restoreScroll(initial), 120);
    }
    scrollHandler = () => {
      readingRatio = docRatio();
      sessionStorage.setItem(posKey, JSON.stringify({ r: readingRatio, ts: ts() }));
      if (progressTimer) clearTimeout(progressTimer);
      progressTimer = setTimeout(() => saveProgress(readingRatio), 400);
    };
    window.addEventListener('scroll', scrollHandler, { passive: true });

    const panel = document.getElementById('layout-panel');
    const bmPanel = document.getElementById('bm-panel');
    const drawer = document.getElementById('drawer');
    // 翻章节流：连点/长按会排队多个 hash 变化，渲染还没跟上就又切一次，
    // 表现为「点了没反应、过一会连跳几章」。250ms 内的重复翻页直接忽略。
    let lastTurnAt = 0;
    const canTurn = () => { const now = Date.now(); if (now - lastTurnAt < 250) return false; lastTurnAt = now; return true; };
    // 纯翻章动作（不含章内翻页），供分页模式翻到首/末页时续翻下一章
    const goChapter = (dir) => {
      const target = dir < 0 ? prevReadableIdx(chapters, idx) : nextReadableIdx(chapters, idx);
      if (target < 0) { toast(dir < 0 ? '已经是第一章' : '已经是最后一章'); return false; }
      if (!canTurn()) return true;
      navigateRead(`/read/${bookId}/${chapters[target].id}`); return true;
    };
    const turnPrev = () => {
      // 分页模式：先翻上一页，翻到首页再由控制器回调 goChapter(-1)
      if (flipPager) return flipPager.flip(-1);
      return goChapter(-1);
    };
    const turnNext = () => {
      if (flipPager) return flipPager.flip(1);
      return goChapter(1);
    };
    // 同一动作在桌面竖排条和手机横排条各有一份按钮，统一按 data-act 分发
    let toggleEdit = () => {};
    const joinBook = async (btn) => {
      const label = btn.querySelector('.tl') || btn;
      btn.disabled = true; label.textContent = '加入中…';
      try {
        await api(`/api/preview/${bookId}/join`, { method: 'POST', body: JSON.stringify({ session: preview.session }) });
        activePreview = null; sessionStorage.removeItem('ink-preview');
        toast('已加入书架，继续阅读');
        // 地址没变时不会触发路由事件，直接重绘，避免按钮一直停在「加入中」
        viewReader(bookId, chapterId);
      } catch (e) {
        btn.disabled = false; label.textContent = '加入书架';
        toast(e.message);
      }
    };
    const acts = {
      back: () => { location.hash = preview ? '/search' : '/shelf'; },
      toc: () => {
        const open = drawer.classList.toggle('open');
        if (open) { buildDrawer(); scrollDrawerToCurrent(); } else exitManage();
      },
      prev: turnPrev,
      next: turnNext,
      layout: () => {
        const open = panel.classList.toggle('open');
        if (open) placeLayoutPanel(); else syncReaderSides();
        bmPanel.classList.remove('open');
        app.querySelectorAll('[data-act="layout"]').forEach(b => b.classList.toggle('on', open));
        app.querySelectorAll('[data-act="bookmark"]').forEach(b => b.classList.remove('on'));
      },
      bookmark: () => {
        const open = bmPanel.classList.toggle('open');
        if (panel.classList.contains('open')) syncReaderSides();
        panel.classList.remove('open');
        app.querySelectorAll('[data-act="layout"]').forEach(b => b.classList.remove('on'));
        if (open) renderBookmarks().catch(e => toast(e.message));
        else markBookmarkBtn();
      },
      cache: () => startCache(bookId, document.getElementById('cache-bar')),
      edit: () => toggleEdit(),
      source: () => openSwitchModal(bookId, b.name, async (r) => {
        const list = await api(`/api/books/${bookId}/chapters`);
        const target = list.find(c => c.title === chapter.title) || list[Math.min(idx, list.length - 1)];
        toast(r.fallback
          ? `该源不可用，已自动切换到「${r.source}」，抓到 ${list.length} 章`
          : `已换源，抓到 ${list.length} 章${r.kept ? `（保留 ${r.kept} 章本地正文）` : ''}${r.dropped ? `（丢弃 ${r.dropped} 章手改）` : ''}`);
        if (!target) return viewReader(bookId, chapterId);
        if (String(target.id) === String(chapterId)) viewReader(bookId, target.id);
        else navigateRead(`/read/${bookId}/${target.id}`);
      }),
      join: (el) => joinBook(el),
    };
    app.querySelectorAll('[data-act]').forEach(el => {
      const fn = acts[el.dataset.act];
      if (fn) el.onclick = (ev) => { ev.stopPropagation(); fn(ev.currentTarget); };
    });
    // 分页模式下 prev/next 先翻页，不能因处于首/末章就禁用
    if (!(flipEnabled() && !preview)) {
      if (idx === 0) app.querySelectorAll('[data-act="prev"]').forEach(el => el.disabled = true);
      if (idx === chapters.length - 1) app.querySelectorAll('[data-act="next"]').forEach(el => el.disabled = true);
    }

    // ---- 书签 ----
    const bmList = document.getElementById('bm-list');
    const bmAdd = document.getElementById('bm-add');
    let bookmarks = [];
    const curSeq = Number(chapters[idx]?.seq ?? idx);
    const markBookmarkBtn = () => {
      const has = bookmarks.some(m => Number(m.chapter_seq) === curSeq);
      app.querySelectorAll('[data-act="bookmark"]').forEach(b => b.classList.toggle('on', has));
      bmAdd.textContent = has ? '取消本章书签' : '收藏此处';
    };
    // 收藏时抓视口中央那一段的原文，作为书签摘要；取不到就留空，不影响跳转。
    const currentQuote = () => {
      const ps = [...document.querySelectorAll('#content p')];
      if (!ps.length) return '';
      const mid = window.innerHeight / 2;
      let best = null, dist = Infinity;
      for (const p of ps) {
        const r = p.getBoundingClientRect();
        if (r.bottom < 0 || r.top > window.innerHeight) continue;
        const d = Math.abs((r.top + r.bottom) / 2 - mid);
        if (d < dist) { dist = d; best = p; }
      }
      return String(best?.textContent || '').trim().slice(0, 80);
    };
    const renderBookmarks = async () => {
      bookmarks = await api(`/api/books/${bookId}/bookmarks`) || [];
      bmList.innerHTML = bookmarks.length ? bookmarks.map(m => {
        const pct = Number(m.pos) > 0 ? Math.round(Number(m.pos) / 10) : 0;
        return `<div class="bm-item" data-seq="${m.chapter_seq}" data-bmid="${m.id}" data-pos="${Number(m.pos) || 0}">
          <div class="bm-item-main">
            <span class="bm-title">${esc(m.title || '第 ' + (Number(m.chapter_seq) + 1) + ' 章')}${pct ? `<span class="bm-pos">${pct}%</span>` : ''}</span>
            ${m.quote ? `<span class="bm-quote">${esc(m.quote)}</span>` : ''}
          </div>
          <button class="bm-del" data-del="${m.id}" aria-label="删除书签">✕</button>
        </div>`;
      }).join('') : '<div class="bm-empty">还没有书签</div>';
      bmList.querySelectorAll('.bm-item').forEach(el => {
        el.onclick = (e) => {
          if (e.target.closest('[data-del]')) return;
          const seq = Number(el.dataset.seq);
          const target = chapters.find(c => Number(c.seq) === seq);
          if (!target) return toast('该章节已不存在');
          const pos = Number(el.dataset.pos) || 0;
          if (pos > 0) pendingBookmarkPos = { chapterId: target.id, ratio: pos / 1000 };
          bmPanel.classList.remove('open');
          if (String(target.id) === String(chapterId)) {
            // 同章跳回收藏点：位置变量没人消费，直接滚过去
            restoreScroll(pos / 1000);
            pendingBookmarkPos = null;
          } else navigateRead(`/read/${bookId}/${target.id}`);
        };
      });
      bmList.querySelectorAll('[data-del]').forEach(btn => btn.onclick = async (e) => {
        e.stopPropagation();
        await api('/api/bookmarks/' + btn.dataset.del, { method: 'DELETE' });
        await renderBookmarks();
      });
      markBookmarkBtn();
    };
    bmAdd.onclick = async () => {
      try {
        const cur = bookmarks.find(m => Number(m.chapter_seq) === curSeq);
        if (cur) { await api('/api/bookmarks/' + cur.id, { method: 'DELETE' }); }
        else await api(`/api/books/${bookId}/bookmarks`, { method: 'POST',
          body: JSON.stringify({ chapter_seq: curSeq, title: chapter.title, pos: Math.round(readingRatio * 1000), quote: currentQuote() }) });
        await renderBookmarks();
        toast(cur ? '已移除本章书签' : '已收藏当前位置');
      } catch (e) { toast(e.message); }
    };
    renderBookmarks().catch(() => {});

    // ---- 目录：点击开合 + 排序 + 搜索 + 批量删除 ----
    const drawerList = document.getElementById('drawer-list');
    const drawerQEl = document.getElementById('drawer-q');
    const drawerQCount = document.getElementById('drawer-q-count');
    // 目录节点惰性渲染：翻章时抽屉多半关着，没必要每章重建上千个节点；首次打开才建一次
    let drawerBuilt = false;
    let drawerQuery = '';
    const buildDrawer = (force) => {
      if (drawerBuilt && !force) return;
      drawerBuilt = true;
      const ordered = tocOrder === 1 ? chapters : chapters.slice().reverse();
      drawerList.innerHTML = ordered.map(c => `<div class="chapter-link ${c.id == chapterId ? 'active' : ''}"
        data-chapter="${c.id}"><span class="cl-title">${esc(c.title)}</span></div>`).join('');
      applyDrawerFilter();
    };
    // 目录内搜标题：只切换节点显隐，不重建 DOM（上千章重建会卡）
    const applyDrawerFilter = () => {
      const q = drawerQuery.trim().toLowerCase();
      let shown = 0;
      drawerList.querySelectorAll('.chapter-link').forEach(el => {
        const hit = !q || el.querySelector('.cl-title').textContent.toLowerCase().includes(q);
        el.classList.toggle('hidden', !hit);
        if (hit) shown++;
      });
      if (drawerQCount) drawerQCount.textContent = q ? `找到 ${shown} 章` : '';
    };
    // 上千章的书打开目录，必须落在正在读的这一章；放在靠上 1/3 处，前后章节都能看到
    const scrollDrawerToCurrent = () => {
      const cur = drawerList.querySelector('.chapter-link.active');
      if (!cur || cur.classList.contains('hidden')) return;
      const target = Math.max(0, cur.offsetTop - Math.round(drawerList.clientHeight / 3));
      drawerList.scrollTop = target;
      if (Math.abs(drawerList.scrollTop - target) > 4) {
        // 抽屉刚展开时高度可能还没算好，下一帧再校正一次
        requestAnimationFrame(() => { drawerList.scrollTop = target; });
      }
    };
    const bulkBar = document.getElementById('drawer-bulk');
    const bulkDelete = document.getElementById('btn-bulk-delete');
    const picked = new Set();
    const updateBulk = () => {
      bulkBar.querySelector('.bulk-count').textContent = `已选 ${picked.size} 章`;
      bulkDelete.disabled = !picked.size;
    };
    const exitManage = () => {
      drawer.classList.remove('managing');
      drawerList.querySelectorAll('.cl-check').forEach(c => c.remove());
      drawerList.querySelectorAll('.chapter-link').forEach(el => el.classList.remove('picked'));
      picked.clear(); updateBulk();
    };
    const manageBtn = document.getElementById('btn-drawer-manage');
    if (manageBtn) manageBtn.onclick = () => {
      if (drawer.classList.contains('managing')) return exitManage();
      drawer.classList.add('managing');
      drawerList.querySelectorAll('.chapter-link').forEach(el => {
        const cb = document.createElement('input');
        cb.type = 'checkbox'; cb.className = 'cl-check'; cb.value = el.dataset.chapter;
        el.prepend(cb);
      });
      updateBulk();
    };
    document.getElementById('btn-bulk-cancel').onclick = exitManage;
    bulkDelete.onclick = async () => {
      if (!picked.size) return;
      if (!await askConfirm(`删除选中的 ${picked.size} 章？正文与缓存一并删除，不可恢复。`, { danger: true })) return;
      try {
        const r = await api(`/api/books/${bookId}/chapters/delete`, {
          method: 'POST', body: JSON.stringify({ ids: [...picked] }),
        });
        toast(`已删除 ${r.deleted} 章，目录剩 ${r.total} 章`);
        exitManage();
        drawer.classList.remove('open');
        invalidateChapters(bookId);
        const list = await api(`/api/books/${bookId}/chapters`);
        if (list.some(c => String(c.id) === String(chapterId))) viewReader(bookId, chapterId);
        else if (list.length) navigateRead(`/read/${bookId}/${list[0].id}`);
        else viewBook(bookId);
      } catch (e) { toast(e.message); }
    };
    document.getElementById('btn-close-drawer').onclick = () => { drawer.classList.remove('open'); exitManage(); };
    // 正序 / 倒序：切换后重建一次目录，并把当前章重新定位到视野里
    document.getElementById('btn-drawer-order').onclick = (e) => {
      tocOrder = -tocOrder;
      localStorage.setItem('ink-toc-order', String(tocOrder));
      e.currentTarget.textContent = tocOrder === 1 ? '正序' : '倒序';
      if (drawer.classList.contains('managing')) exitManage();
      buildDrawer(true);
      if (drawerQuery.trim()) drawerList.scrollTop = 0;
      else scrollDrawerToCurrent();
    };
    // 目录内搜章节
    drawerQEl.oninput = () => {
      drawerQuery = drawerQEl.value;
      if (drawer.classList.contains('managing')) exitManage();
      buildDrawer(true);
      drawerList.scrollTop = 0;
    };
    drawerQEl.onkeydown = (e) => {
      if (e.key === 'Escape') { drawerQEl.value = ''; drawerQuery = ''; buildDrawer(true); scrollDrawerToCurrent(); }
    };
    drawerList.onclick = (e) => {
      const item = e.target.closest('.chapter-link');
      if (!item) return;
      if (drawer.classList.contains('managing')) {
        const cb = item.querySelector('.cl-check');
        const on = !picked.has(item.dataset.chapter);
        if (on) picked.add(item.dataset.chapter); else picked.delete(item.dataset.chapter);
        if (cb) cb.checked = on;
        item.classList.toggle('picked', on);
        updateBulk();
        return;
      }
      const target = item.dataset.chapter;
      if (target === String(chapterId)) { drawer.classList.remove('open'); return; }
      // 阅读页内跳章必须替换当前历史记录，否则返回时回到跳转前的章节而不是书架
      navigateRead(`/read/${bookId}/${target}`);
    };

    [['lp-font', 'font'], ['lp-line', 'line'], ['lp-space', 'space'], ['lp-width', 'width']]
      .forEach(([id, key]) => {
        document.getElementById(id).oninput = e => saveLayout({ [key]: Number(e.target.value), preset: 'custom' });
      });
    app.querySelectorAll('[data-shortcut]').forEach(b => b.onclick = (e) => {
      e.stopPropagation();
      if (recordingShortcut) {
        recordingShortcut.btn.textContent = shortcutLabel(readShortcuts()[recordingShortcut.which]);
        recordingShortcut.btn.classList.remove('recording');
      }
      recordingShortcut = { which: b.dataset.shortcut, btn: b };
      b.textContent = '请按键…';
      b.classList.add('recording');
      toast('请按要绑定的按键或鼠标侧键');
    });
    app.querySelectorAll('[data-preset]').forEach(b => b.onclick = () => {
      const p = b.dataset.preset;
      saveLayout(PRESETS[p]);
      document.getElementById('lp-line').value = PRESETS[p].line;
      document.getElementById('lp-space').value = PRESETS[p].space;
      toast({ compact: '紧凑排版', normal: '标准排版', loose: '疏朗排版' }[p]);
    });
    // 主题在阅读页内直接切换，夜里看不用退回设置页；选择与其他入口共用同一份偏好。
    // 注意：按钮属性不能叫 data-theme，否则会命中全局 [data-theme="paper"] 配色，按钮自己被染色。
    app.querySelectorAll('.lp-theme').forEach(b => b.onclick = (e) => {
      e.stopPropagation();
      state.theme = b.dataset.pick;
      localStorage.setItem('ink-theme', state.theme);
      applyTheme();
      app.querySelectorAll('.lp-theme').forEach(x => x.classList.toggle('on', x.dataset.pick === state.theme));
    });
    // 翻页方式切换：保存偏好后重绘当前章，让分页控制器按新模式建立/销毁
    app.querySelectorAll('.lp-flip').forEach(b => b.onclick = (e) => {
      e.stopPropagation();
      const on = b.dataset.flip === 'on';
      setFlipMode(on);
      app.querySelectorAll('.lp-flip').forEach(x => x.classList.toggle('on', (x.dataset.flip === 'on') === on));
      viewReader(bookId, chapterId);
    });
    // 点正文或空白处收起面板（面板内部、工具按钮自身都不触发）
    app.onclick = (e) => {
      const inLayout = panel.contains(e.target), inBm = bmPanel.contains(e.target);
      if (panel.classList.contains('open') && !inLayout) {
        panel.classList.remove('open');
        syncReaderSides();
        app.querySelectorAll('[data-act="layout"]').forEach(b => b.classList.remove('on'));
      }
      if (bmPanel.classList.contains('open') && !inBm) {
        bmPanel.classList.remove('open');
        markBookmarkBtn();
      }
      // 点目录外部收起抽屉（工具按钮自身 stopPropagation，不会误触）
      if (drawer.classList.contains('open') && !drawer.contains(e.target)) {
        drawer.classList.remove('open');
        exitManage();
      }
    };
    // 手机：上方 2/3 仍是左中右三块隐形热区（左 27% 上一章、右 27% 下一章、中间 46% 工具栏），
    // 下方 1/3 整宽都是下一章——拇指单手阅读时最自然的落点，不再误触上一章或工具栏。
    // 用 document 级监听而不是盖透明层，滚动和选中文字都不受影响。
    if (isPhone()) {
      const readerEl = app.querySelector('.reader');
      const setZen = (on) => { readerZen = on; readerEl.classList.toggle('zen', on); };
      zoneHandler = (e) => {
        if (editing || window.getSelection().toString()) return;
        if (!document.body.contains(readerEl)) return;
        if (panel.classList.contains('open') || bmPanel.classList.contains('open') || drawer.classList.contains('open')) return;
        // 顶栏、底栏、抽屉、面板、弹窗、按钮/输入框都不算热区
        if (e.target.closest('button,a,input,textarea,select,label,.reader-top,.reader-foot,.reader-panel,.layout-panel,.chapter-drawer,.cache-bar,.sidebar,.mobile-bar,.nav-mask,.modal-mask,.confirm-modal,.toast')) return;
        const x = e.clientX;
        const y = e.clientY;
        const w = window.innerWidth || document.documentElement.clientWidth;
        const h = window.innerHeight || document.documentElement.clientHeight;
        // 下方 1/3 整宽下一章：优先判定，覆盖原来的左下(上一章)/中下(工具栏)/右下(下一章)
        if (y > h * 2 / 3) { if (turnNext()) setZen(true); return; }
        // 上方 2/3 维持原有左/中/右分区；触屏翻页顺手收回工具栏，新章保持沉浸
        if (x < w * 0.27) { if (turnPrev()) setZen(true); return; }
        if (x > w * 0.73) { if (turnNext()) setZen(true); return; }
        setZen(!readerEl.classList.contains('zen'));
      };
      document.addEventListener('click', zoneHandler);
    } else {
      syncReaderSides();
      // 正文宽度变化（页宽、滚动条出现、字体加载完）后跟着重算
      if (window.ResizeObserver) {
        readerRO = new ResizeObserver(() => syncReaderSides());
        const rd = document.querySelector('.reader');
        if (rd) readerRO.observe(rd);
      }
    }

    // ---- 章内分页翻书：App 壳与手机 web 默认启用，桌面 web 可手动打开 ----
    // contentEl 必须在 createFlipPager 之前定义（下方编辑逻辑复用同一引用），否则 TDZ 报错。
    const contentEl = document.getElementById('content');
    if (flipEnabled() && !preview && !editing) {
      flipPager = createFlipPager({
        viewer: document.getElementById('viewer'),
        content: contentEl,
        header: app.querySelector('.reader-top'),
        ratio: readingRatio,
        isBlocked: () => editing || panel.classList.contains('open') || bmPanel.classList.contains('open') || drawer.classList.contains('open'),
        onProgress: (r) => {
          readingRatio = r;
          sessionStorage.setItem(posKey, JSON.stringify({ r, ts: ts() }));
          if (progressTimer) clearTimeout(progressTimer);
          progressTimer = setTimeout(() => saveProgress(r), 400);
        },
        onFlipEdge: (dir) => goChapter(dir),
        onZen: () => {
          if (readerWrap && !readerWrap.classList.contains('zen')) {
            readerZen = true; readerWrap.classList.add('zen');
          }
        },
      });
      // 手机横排工具栏下的页码由控制器绘制，原章末编辑条隐藏
      const foot = document.getElementById('reader-foot');
      if (foot) foot.hidden = true;
    }

    keyHandler = (e) => {
      if (recordingShortcut) return;
      if (editing || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      const s = readShortcuts();
      const code = e.code || e.key;
      if (s.prev === code) { e.preventDefault(); turnPrev(); }
      if (s.next === code) { e.preventDefault(); turnNext(); }
    };
    window.addEventListener('keydown', keyHandler);
    // 桌面端侧键翻页交给全局常驻监听（见文件末尾），这里只登记翻页动作。
    // 关键：翻页会触发 route() → clearKeyHandler()，若把 auxclick 监听注册在页面内，
    // mousedown 触发翻页后监听就被移除，随后的 auxclick 拦不住浏览器「后退」→ 死循环。
    if (!isPhone()) readerTurn = { prev: turnPrev, next: turnNext, isEditing: () => editing };

    // ---- 正文原位编辑：点「编辑」进入，再点同一个按钮保存 ----
    const readerFoot = document.getElementById('reader-foot');
    const setMode = (on) => {
      // 编辑需要连续滚动 + contenteditable，多列分页放不下光标：进编辑态先销毁分页控制器，
      // 并按当前页对应的 ratio 恢复文档滚动，避免光标落到章首。
      const ratioBefore = flipPager ? flipPager.ratio() : docRatio();
      if (on && flipPager) {
        flipPager.destroy(); flipPager = null;
        const max = document.documentElement.scrollHeight - document.documentElement.clientHeight;
        if (max > 0) window.scrollTo(0, Math.round(ratioBefore * max));
      }
      // 先冻结位置：进入编辑态会改 contenteditable、光标、手机键盘，任何一步都可能把页面带走
      const lockedRatio = ratioBefore;
      const lockedY = window.scrollY;
      if (on) readingRatio = lockedRatio;
      editing = on;
      contentEl.classList.toggle('editing', on);
      if (on) {
        contentEl.setAttribute('contenteditable', 'plaintext-only');
        if (!contentEl.isContentEditable) contentEl.setAttribute('contenteditable', 'true');
      } else {
        contentEl.removeAttribute('contenteditable');
      }
      app.querySelectorAll('[data-act="edit"]').forEach(b => {
        const t = b.querySelector('.tl');
        if (t) t.textContent = on ? '保存' : '编辑';
        b.title = on ? '保存本章修改' : '编辑正文';
        b.classList.toggle('on', on);
      });
      if (readerFoot) {
        if (on) {
          readerFoot.hidden = false;
          readerFoot.innerHTML = '<span class="foot-tip">编辑中 · 改完点「保存」写入正文</span>'
            + (chapter.edited ? '<button class="btn btn-sm btn-danger" id="btn-reset-chapter">恢复原文</button>' : '');
          const rb = readerFoot.querySelector('#btn-reset-chapter');
          if (rb) rb.onclick = async () => {
            if (!await askConfirm('恢复为书源原文？你的修改将被清除。', { danger: true })) return;
            try {
              await api('/api/chapters/' + chapterId + '/reset', { method: 'POST' });
              toast('已恢复原文');
              viewReader(bookId, chapterId);
            } catch (e) { toast(e.message); }
          };
        } else {
          readerFoot.hidden = true;
          readerFoot.innerHTML = '';
        }
      }
      if (on) {
        // 光标落在当前视口内的文字上，不扔到全文末尾；之后按「比例」多帧恢复滚动。
        const x = Math.max(8, Math.min(window.innerWidth - 8, window.innerWidth / 2));
        const y = Math.max(8, Math.min(window.innerHeight - 8, window.innerHeight * 0.35));
        let caret = null;
        try {
          if (document.caretRangeFromPoint) caret = document.caretRangeFromPoint(x, y);
          else if (document.caretPositionFromPoint) {
            const p = document.caretPositionFromPoint(x, y);
            if (p) { caret = document.createRange(); caret.setStart(p.offsetNode, p.offset); caret.collapse(true); }
          }
        } catch {}
        if (!caret || !contentEl.contains(caret.startContainer)) caret = null;
        contentEl.focus({ preventScroll: true });
        if (caret) {
          const sel = window.getSelection();
          sel.removeAllRanges(); sel.addRange(caret);
        }
        const restore = () => {
          const h = document.documentElement;
          const max = h.scrollHeight - h.clientHeight;
          window.scrollTo(0, max > 0 ? Math.round(lockedRatio * max) : lockedY);
        };
        requestAnimationFrame(() => { restore(); requestAnimationFrame(restore); });
        setTimeout(restore, 80);
        setTimeout(() => {
          restore();
          readingRatio = docRatio();
          sessionStorage.setItem(posKey, JSON.stringify({ r: readingRatio, ts: Date.now() }));
        }, 240);
        // iOS 键盘弹出会改 visualViewport，再补一次，避免手机上仍跳回章首
        if (window.visualViewport) {
          let vvTimer = 0;
          const onVV = () => {
            restore();
            clearTimeout(vvTimer);
            vvTimer = setTimeout(() => window.visualViewport.removeEventListener('resize', onVV), 700);
          };
          window.visualViewport.addEventListener('resize', onVV);
        }
      }
    };
    const saveEdit = async () => {
      const text = contentEl.innerText.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n');
      if (!text.trim()) { toast('正文为空，未保存'); return; }
      try {
        await api('/api/chapters/' + chapterId + '/content', { method: 'PUT', body: JSON.stringify({ content: text }) });
        await saveProgress();
        toast('正文已保存');
        viewReader(bookId, chapterId);
      } catch (e) { toast(e.message); }
    };
    if (!preview) {
      toggleEdit = () => { if (editing) saveEdit(); else setMode(true); };
      saveProgress().catch(() => {});
    }
  } catch (e) { toast(e.message); navigate('/shelf'); }
}

// ---------- 书源管理 ----------
async function viewSources() {
  shell(`<div class="page-head"><div>
      <div class="page-title">书源管理</div>
      <div class="page-sub">只保留小说类书源 · 兼容主流书源规则</div>
    </div><div style="display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn" id="btn-dedupe">去重</button>
      <button class="btn" id="btn-bench">一键测速</button>
      <button class="btn" id="btn-clean">批量清理</button>
      <button class="btn" id="btn-clear">清空</button>
      <button class="btn btn-primary" id="btn-add">导入书源</button>
    </div></div>
    <div id="bench-status" class="status-line"></div>
    <div id="source-table"><div class="loading">载入中…</div></div>`, 'sources');
  document.getElementById('btn-add').onclick = openSourceImport;
  document.getElementById('btn-dedupe').onclick = async () => {
    if (!await askConfirm('按地址和名称去除重复书源？保留权重高、先导入的。')) return;
    try { const r = await api('/api/sources/dedupe', { method: 'POST', body: '{}' }); toast(`已去除 ${r.removed} 个重复源`); viewSources(); }
    catch (e) { toast(e.message); }
  };
  document.getElementById('btn-clean').onclick = openCleanModal;
  document.getElementById('btn-bench').onclick = startBench;
  document.getElementById('btn-clear').onclick = async () => {
    if (!await askConfirm('确定清空所有书源？', { danger: true })) return;
    await api('/api/sources/clear', { method: 'POST' }); toast('已清空'); viewSources();
  };
  try {
    const sources = await api('/api/sources');
    state.sources = sources;
    const box = document.getElementById('source-table');
    if (!sources.length) { box.innerHTML = '<div class="empty">还没有书源，点击「导入书源」添加书源规则</div>'; return; }
    box.innerHTML = `<table class="table"><thead><tr>
      <th>名称</th><th>地址</th><th>类型</th><th>启用</th><th>测速</th><th>操作</th>
    </tr></thead><tbody>${sources.map(s => `<tr data-id="${s.id}">
      <td>${esc(s.name)}</td>
      <td class="url-cell" title="${esc(s.url)}">${esc(s.url)}</td>
      <td>${isNovelSrc(s) ? '<span class="tag">小说</span>' : '<span class="tag tag-warn">非小说</span>'}</td>
      <td><button class="switch ${s.enabled ? 'on' : ''}" data-toggle="${s.id}"></button></td>
      <td><button class="btn btn-sm" data-test="${s.id}">测试</button> <span data-ms="${s.id}" class="ms">${s.last_ok === 1 ? `${s.last_ms}ms` : s.last_ok === 0 ? '失败' : ''}</span></td>
      <td><button class="btn btn-sm btn-danger" data-del="${s.id}">删除</button></td>
    </tr>`).join('')}</tbody></table>`;
    box.querySelectorAll('[data-toggle]').forEach(b => b.onclick = async () => {
      const on = !b.classList.contains('on');
      b.classList.toggle('on', on);
      await api('/api/sources/' + b.dataset.toggle, { method: 'PUT', body: JSON.stringify({ enabled: on ? 1 : 0 }) });
    });
    box.querySelectorAll('[data-test]').forEach(b => b.onclick = async () => {
      b.textContent = '测试中';
      try {
        const r = await api('/api/sources/test/' + b.dataset.test, { method: 'POST' });
        b.textContent = '测试';
        box.querySelector(`[data-ms="${b.dataset.test}"]`).textContent = r.ok ? `${r.ms}ms` : '失败';
      } catch (e) { b.textContent = '测试'; toast(e.message); }
    });
    box.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      if (!await askConfirm('删除该书源？', { danger: true })) return;
      await api('/api/sources/' + b.dataset.del, { method: 'DELETE' }); viewSources();
    });
  } catch (e) { toast(e.message); }
}

let benchEs = null;
function startBench() {
  const status = document.getElementById('bench-status');
  const btn = document.getElementById('btn-bench');
  if (benchEs) { benchEs.close(); benchEs = null; btn.textContent = '一键测速'; return; }
  btn.textContent = '停止测速';
  status.textContent = '正在测速…';
  benchEs = new EventSource('/api/sources/bench');
  benchEs.addEventListener('meta', e => { status.textContent = `测速中 0/${JSON.parse(e.data).total}`; });
  benchEs.addEventListener('progress', e => {
    const d = JSON.parse(e.data); status.textContent = `测速中 ${d.done}/${d.total}`;
  });
  benchEs.addEventListener('result', e => {
    const d = JSON.parse(e.data);
    const cell = document.querySelector(`[data-ms="${d.id}"]`);
    if (cell) cell.textContent = d.ok ? `${d.ms}ms` : '失败';
  });
  const finish = (msg) => {
    status.textContent = msg; btn.textContent = '一键测速';
    if (benchEs) { benchEs.close(); benchEs = null; }
  };
  benchEs.addEventListener('done', e => {
    const d = JSON.parse(e.data); finish(`测速完成：${d.okCount}/${d.done} 个可用`);
  });
  benchEs.onerror = () => finish('测速连接中断');
}

function openCleanModal() {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `<div class="modal">
    <h3>批量清理书源</h3>
    <div class="hint">测速结果会作为清理依据。未测过的书源不会被删除。</div>
    <label class="check"><input type="checkbox" id="cl-nonnovel" checked> 删除非小说类（漫画/动漫等）</label>
    <label class="check"><input type="checkbox" id="cl-failed" checked> 删除测活失败的书源</label>
    <label class="check"><input type="checkbox" id="cl-slow"> 删除响应超过 <input class="input num" id="cl-ms" value="5000" type="number"> ms 的书源</label>
    <div class="modal-foot"><button class="btn" id="cl-cancel">取消</button>
      <button class="btn btn-danger" id="cl-ok">开始清理</button></div>
  </div>`;
  document.body.appendChild(mask);
  mask.querySelector('#cl-cancel').onclick = () => mask.remove();
  mask.querySelector('#cl-ok').onclick = async () => {
    const body = {
      removeNonNovel: mask.querySelector('#cl-nonnovel').checked,
      removeFailed: mask.querySelector('#cl-failed').checked,
      maxMs: mask.querySelector('#cl-slow').checked ? Number(mask.querySelector('#cl-ms').value) || 0 : 0,
    };
    if (!await askConfirm('确认按以上条件清理书源？此操作不可撤销。', { danger: true })) return;
    try {
      const r = await api('/api/sources/clean', { method: 'POST', body: JSON.stringify(body) });
      toast(`已清理 ${r.removed} 个书源`); mask.remove(); viewSources();
    } catch (e) { toast(e.message); }
  };
}

function openSourceImport() {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `<div class="modal">
    <h3>导入书源</h3>
    <div class="hint">导入时自动过滤漫画等非小说类书源，并按地址去重。</div>
    <div class="field"><label>粘贴书源规则（JSON 数组）</label>
      <textarea class="textarea" id="src-json" rows="9" placeholder='[{"bookSourceUrl":"https://...","bookSourceName":"...","searchUrl":"...",...}]'></textarea></div>
    <div class="field"><label>或填写书源订阅地址</label>
      <input class="input" id="src-url" placeholder="https://example.com/sources.json"></div>
    <label class="check"><input type="checkbox" id="src-novel" checked> 仅导入小说类书源</label>
    <div class="modal-foot"><button class="btn" id="src-cancel">取消</button>
      <button class="btn btn-primary" id="src-ok">导入</button></div>
  </div>`;
  document.body.appendChild(mask);
  mask.querySelector('#src-cancel').onclick = () => mask.remove();
  mask.querySelector('#src-ok').onclick = async () => {
    const json = mask.querySelector('#src-json').value;
    const url = mask.querySelector('#src-url').value;
    if (!json && !url) return toast('请粘贴 JSON 或填写地址');
    try {
      const r = await api('/api/sources/import', { method: 'POST', body: JSON.stringify({
        json, url, onlyNovel: mask.querySelector('#src-novel').checked,
      }) });
      toast(`导入 ${r.added} 个，过滤 ${r.skipped} 个`); mask.remove(); viewSources();
    } catch (e) { toast(e.message); }
  };
}

// 本地书仓：检索已加入书架的本地书原文件是否有更新（批量同步），并导入书仓里新增的书
async function openImport() {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `<div class="modal modal-wide">
    <h3>本地书仓</h3>
    <div class="hint" id="lib-dir">正在检索本地书仓…</div>
    <div class="lib-section-title">本地书同步 <span class="lib-hint" id="chg-count"></span></div>
    <div class="local-list local-list-sm" id="chg-list"><div class="hint">请稍候…</div></div>
    <div class="lib-actions">
      <button class="btn btn-sm" id="chg-all">全选有更新</button>
      <button class="btn btn-sm btn-primary" id="chg-sync">一键同步选中</button>
      <span class="lib-hint">保留阅读进度、书签和手改内容</span>
    </div>
    <div class="lib-result" id="lib-result"></div>
    <div class="lib-section-title">未加入书架 <span class="lib-hint" id="lib-count"></span></div>
    <div class="local-list local-list-sm" id="lib-list"><div class="hint">请稍候…</div></div>
    <div class="modal-foot">
      <button class="btn btn-sm" id="lib-all">全选未加入</button>
      <span class="spacer"></span>
      <button class="btn" id="lib-cancel">取消</button>
      <button class="btn btn-primary" id="lib-ok">加入书架</button>
    </div>
  </div>`;
  document.body.appendChild(mask);
  mask.querySelector('#lib-cancel').onclick = () => mask.remove();
  mask.onclick = e => { if (e.target === mask) mask.remove(); };

  const [lib, changes] = await Promise.all([
    api('/api/local-library').catch(e => ({ error: e.message, files: [], pending: 0, dir: '' })),
    api('/api/local-library/changes').catch(e => ({ error: e.message, files: [], changedCount: 0, dir: '' })),
  ]);
  if (lib.error || changes.error) {
    mask.querySelector('#lib-dir').textContent = '检索失败：' + (lib.error || changes.error);
  } else {
    mask.querySelector('#lib-dir').textContent = `本地书仓：${changes.dir} · 已加入 ${changes.total} 本（${changes.changedCount} 本有更新）· 未加入 ${lib.pending} 本`;
  }

  // 已加入的本地书：有更新的默认勾选，其余可手动勾选强制同步
  const localRows = changes.files || [];
  mask.querySelector('#chg-count').textContent = `${changes.changedCount || 0} 本有更新`;
  mask.querySelector('#chg-list').innerHTML = localRows.length
    ? localRows.map(f => `<label class="local-row ${f.changed ? 'local-row-changed' : ''}">
        <input type="checkbox" class="chg-cb" data-id="${f.id}" ${f.changed ? 'checked' : ''}>
        <span class="local-name">${esc(f.name)}${f.changed ? ' <span class="tag tag-similar">有更新</span>' : ''}</span>
        <span class="local-author">${esc(f.author || '未知作者')}</span>
        <span class="local-size">${f.chapters} 章</span>
      </label>`).join('')
    : '<div class="hint">书架里还没有本地书。</div>';
  mask.querySelector('#chg-all').onclick = () => {
    mask.querySelectorAll('.chg-cb').forEach(x => { x.checked = true; });
  };

  // 未加入书架的文件
  const pending = (lib.files || []).filter(f => !f.added);
  mask.querySelector('#lib-count').textContent = `${pending.length} 本`;
  mask.querySelector('#lib-list').innerHTML = pending.length
    ? pending.map((f, i) => `<label class="local-row">
        <input type="checkbox" class="lib-cb" data-path="${esc(f.path)}" ${i < 50 ? 'checked' : ''}>
        <span class="local-name">${esc(f.name)}</span>
        <span class="local-author">${esc(f.author || '未知作者')}</span>
        <span class="local-size">${(f.size / 1024 / 1024).toFixed(1)} MB</span>
      </label>`).join('')
    : '<div class="hint">本地书仓里的书都已加入书架。</div>';
  mask.querySelector('#lib-all').onclick = () => {
    mask.querySelectorAll('.lib-cb').forEach(x => { x.checked = true; });
  };

  // 批量同步：逐本走安全同步接口，失败的单列出来（如安全阀拦截严重不匹配）
  mask.querySelector('#chg-sync').onclick = async (ev) => {
    const ids = [...mask.querySelectorAll('.chg-cb:checked')].map(x => Number(x.dataset.id));
    if (!ids.length) return toast('请选择要同步的书籍');
    if (!await askConfirm(`将从原文件同步 ${ids.length} 本书的目录和正文，阅读进度、书签和手改内容都会保留。继续？`, { okText: '开始同步' })) return;
    ev.target.disabled = true; ev.target.textContent = '同步中…';
    try {
      const r = await api('/api/local-library/sync', { method: 'POST', body: JSON.stringify({ ids }) });
      // 阅读页目录走 chaptersCache：批量同步改了章节，必须逐本清缓存，
      // 否则之前打开过的书进来仍是旧目录（详情页单本同步本来就清，批量漏了）。
      // 放在失败分支之前，部分成功时成功的那几本也要立刻生效。
      for (const x of r.results || []) if (x.ok) invalidateChapters(x.id);
      const bad = (r.results || []).filter(x => !x.ok);
      toast(`已同步 ${r.success} 本${r.failed ? `，失败 ${r.failed} 本` : ''}`);
      if (bad.length) {
        mask.querySelector('#lib-result').innerHTML = `<div class="hint">以下书籍未能同步：${bad.map(x => `${esc(x.name || String(x.id))}（${esc(x.error)}）`).join('；')}</div>`;
        ev.target.disabled = false; ev.target.textContent = '一键同步选中';
        return;
      }
      mask.remove(); viewShelf();
    } catch (e) { toast(e.message); ev.target.disabled = false; ev.target.textContent = '一键同步选中'; }
  };

  mask.querySelector('#lib-ok').onclick = async (ev) => {
    const paths = [...mask.querySelectorAll('.lib-cb:checked')].map(x => x.dataset.path);
    if (!paths.length) return toast('请选择要加入的书籍');
    ev.target.disabled = true; ev.target.textContent = '加入中…';
    try {
      const r = await api('/api/local-library/import', { method: 'POST', body: JSON.stringify({ paths }) });
      toast(`已加入 ${r.imported.length} 本，正在自动检索书籍信息`);
      mask.remove(); viewShelf();
    } catch (e) { toast(e.message); ev.target.disabled = false; ev.target.textContent = '加入书架'; }
  };
}

// ---------- 设置 ----------
function viewSettings() {
  shell(`<div class="page-head"><div><div class="page-title">设置</div></div></div>
    <div class="settings-wrap">
      <div class="field"><label>阅读主题</label>
        <select class="select" id="theme-select">
          <option value="light">日间宣纸</option><option value="paper">羊皮纸</option>
          <option value="green">护眼绿</option><option value="ink">夜间墨色</option>
        </select></div>
      <div class="field"><label>备份书架</label>
        <button class="btn btn-sm" id="btn-export-backup">导出备份</button>
        <div class="hint" style="margin:6px 0 0">打包书架、阅读进度、书签、正文（含手动修改）与封面为一个文件。建议定期下载保存。</div>
      </div>
      <div class="field"><label>异常简介</label>
        <button class="btn btn-sm" id="btn-clean-intros">检查并清理乱码简介</button>
        <div class="hint" style="margin:6px 0 0">只清理被书源抓成网页导航或脚本的内容；正常的长简介、多段对白与手动填写都不受影响。</div>
      </div>
      <div class="field"><label>离线缓存</label>
        <div class="hint" id="storage-info">正在读取…</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
          <button class="btn btn-sm" id="btn-clear-device">清除本机离线缓存</button>
          <button class="btn btn-sm" id="btn-clear-nas">清除 NAS 章节缓存</button>
        </div>
        <div class="hint" style="margin:6px 0 0">「本机」是当前浏览器 / 主屏幕 App 缓存的章节，清完仍保留离线壳；「NAS」是服务器库里抓取过的正文。两者都只清缓存，不动你编辑过的章节。</div>
      </div>
      <div class="hint" style="border-top:1px solid var(--line);padding-top:16px">
        <b>存储说明</b><br>
        · 程序与 SQLite 主库：SSD 空间（vol1）<br>
        · 书库原文、封面与缓存：机械盘空间（vol3）<br>
        · 正文修改保存在本地数据库，不会同步到书源网站<br>
        · 书籍信息从书源抓取并缓存到本地封面，不依赖第三方站点
      </div>
    </div>`, 'settings');
  const sel = document.getElementById('theme-select');
  sel.value = state.theme;
  sel.onchange = () => { state.theme = sel.value; localStorage.setItem('ink-theme', sel.value); applyTheme(); };
  document.getElementById('btn-export-backup').onclick = async (ev) => {
    ev.target.disabled = true;
    ev.target.textContent = '正在打包…';
    try {
      const res = await fetch('/api/backup/export');
      if (!res.ok) {
        let msg = res.statusText;
        try { msg = (await res.json()).error || msg; } catch {}
        throw new Error(msg);
      }
      const m = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
      const name = m ? m[1] : `inkreader-backup-${Date.now()}.tar.gz`;
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url; a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('备份已开始下载');
    } catch (e) { toast('导出失败：' + e.message); }
    finally { ev.target.disabled = false; ev.target.textContent = '导出备份'; }
  };
  document.getElementById('btn-clean-intros').onclick = async (ev) => {
    ev.target.disabled = true;
    try {
      const check = await api('/api/books/clean-intros', { method: 'POST', body: '{}' });
      if (!check.bad.length) return toast('没有发现乱码简介');
      if (!await askConfirm(`发现 ${check.bad.length} 本简介异常：${check.bad.slice(0, 3).map(b => b.name).join('、')}${check.bad.length > 3 ? ' 等' : ''}。是否清空这些简介？`)) return;
      const r = await api('/api/books/clean-intros', { method: 'POST', body: JSON.stringify({ apply: true }) });
      toast(`已清理 ${r.cleared} 本异常简介`);
    } catch (e) { toast(e.message); }
    finally { ev.target.disabled = false; }
  };
  // 离线缓存占用与释放
  const storageInfo = document.getElementById('storage-info');
  const refreshStorage = async () => {
    let n = 0;
    try { n = await deviceCacheTotal(); } catch {}
    let est = null;
    try { est = await navigator.storage?.estimate?.(); } catch {}
    storageInfo.textContent = `本机已缓存 ${n} 个数据请求${est?.usage ? ` · 浏览器站点占用约 ${formatBytes(est.usage)}` : ''}`;
  };
  refreshStorage();
  document.getElementById('btn-clear-device').onclick = async (ev) => {
    if (!await askConfirm('清除本机的离线章节缓存？离线壳和设置会保留，之后断网无法阅读未重新缓存的章节。', { danger: true })) return;
    ev.target.disabled = true;
    try {
      const n = await clearAllDeviceCache();
      toast(n ? `已释放本机 ${n} 个缓存请求` : '本机没有可释放的缓存');
      refreshStorage();
    } catch (e) { toast(e.message); }
    finally { ev.target.disabled = false; }
  };
  document.getElementById('btn-clear-nas').onclick = async (ev) => {
    if (!await askConfirm('清除 NAS 上所有已抓取的章节正文？本地书与手动编辑的章节不受影响，但以后阅读需要重新联网抓取。', { danger: true })) return;
    ev.target.disabled = true;
    try {
      const r = await api('/api/cache/clear', { method: 'POST', body: '{}' });
      toast(`已释放 ${r.cleared} 章 NAS 缓存`);
    } catch (e) { toast(e.message); }
    finally { ev.target.disabled = false; }
  };
}

function applyTheme() { document.documentElement.dataset.theme = state.theme; }
// 排版按设备分别存储：手机与桌面各一套，互不影响
const isPhone = () => window.matchMedia('(max-width: 800px)').matches;

// 翻页快捷键：键盘存物理键位 code（不受输入法影响），鼠标侧键存 Mouse3/Mouse4
const SHORTCUT_DEFAULTS = { prev: 'ArrowLeft', next: 'ArrowRight' };
function readShortcuts() {
  try { return { ...SHORTCUT_DEFAULTS, ...JSON.parse(localStorage.getItem('read-shortcuts') || '{}') }; }
  catch { return { ...SHORTCUT_DEFAULTS }; }
}
function saveShortcuts(s) { localStorage.setItem('read-shortcuts', JSON.stringify(s)); }
function shortcutFromEvent(e) {
  if (e.type === 'mousedown') return e.button === 3 ? 'Mouse3' : e.button === 4 ? 'Mouse4' : null;
  if (e.type === 'keydown') {
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return null;
    return e.code || e.key;
  }
  return null;
}
function shortcutLabel(v) {
  if (!v) return '未设置';
  if (v === 'Mouse3') return '鼠标侧键 1';
  if (v === 'Mouse4') return '鼠标侧键 2';
  if (v === 'ArrowLeft') return '← 左方向键';
  if (v === 'ArrowRight') return '→ 右方向键';
  if (v === 'ArrowUp') return '↑ 上方向键';
  if (v === 'ArrowDown') return '↓ 下方向键';
  if (v === 'Space') return '空格';
  if (v === 'PageUp') return 'Page Up';
  if (v === 'PageDown') return 'Page Down';
  if (v.startsWith('Key')) return v.slice(3);
  if (v.startsWith('Digit')) return v.slice(5);
  if (v.startsWith('Numpad')) return '小键盘 ' + v.slice(6);
  return v;
}
function finishShortcut(v) {
  if (!recordingShortcut) return;
  const { which, btn } = recordingShortcut;
  const s = readShortcuts();
  const other = which === 'prev' ? 'next' : 'prev';
  if (s[other] === v) {
    toast('这个键已分配给「' + (other === 'prev' ? '上一页' : '下一页') + '」，换一个');
    return; // 保持录制态，让用户重按
  }
  recordingShortcut = null;
  s[which] = v;
  saveShortcuts(s);
  btn.textContent = shortcutLabel(v);
  btn.classList.remove('recording');
  toast('已设置' + (which === 'prev' ? '上一页' : '下一页') + '：' + shortcutLabel(v));
}
// 捕获阶段拦截，保证「按键即录制」，不会同时触发翻页或浏览器前进/后退
window.addEventListener('keydown', (e) => {
  if (!recordingShortcut) return;
  if (e.key === 'Escape') {
    e.preventDefault(); e.stopPropagation();
    const { which, btn } = recordingShortcut;
    btn.textContent = shortcutLabel(readShortcuts()[which]);
    btn.classList.remove('recording');
    recordingShortcut = null;
    toast('已取消设置');
    return;
  }
  const v = shortcutFromEvent(e);
  if (!v) return;
  e.preventDefault(); e.stopPropagation();
  finishShortcut(v);
}, true);
window.addEventListener('mousedown', (e) => {
  if (!recordingShortcut) return;
  const v = shortcutFromEvent(e);
  if (!v) return;
  e.preventDefault(); e.stopPropagation();
  finishShortcut(v);
}, true);
// 录制时按侧键，mousedown 已被上面吞掉；auxclick 还会触发浏览器前进/后退，必须一起拦
window.addEventListener('auxclick', (e) => {
  if (!recordingShortcut) return;
  if (e.button === 3 || e.button === 4) { e.preventDefault(); e.stopPropagation(); }
}, true);

// 桌面阅读页侧键翻页：全局常驻，不随 viewReader 重渲染注册/移除。
// mousedown 负责翻页，auxclick / mouseup 负责吞掉浏览器默认前进/后退 —— 二者缺一仍会死循环。
// 用 location.hash 判断是否阅读页，离开阅读页 readerTurn 会被清空，侧键恢复浏览器默认行为。
const sideTarget = (e) => {
  if (e.button !== 3 && e.button !== 4) return null;
  if (recordingShortcut || !readerTurn) return null;
  if (!location.hash.startsWith('#/read/')) return null;
  if (readerTurn.isEditing && readerTurn.isEditing()) return null;
  const t = e.target;
  if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.tagName === 'SELECT')) return null;
  const v = e.button === 3 ? 'Mouse3' : 'Mouse4';
  const s = readShortcuts();
  if (s.prev === v) return 'prev';
  if (s.next === v) return 'next';
  return null;
};
window.addEventListener('mousedown', (e) => {
  const act = sideTarget(e);
  if (!act) return;
  e.preventDefault(); e.stopPropagation();
  if (act === 'prev') readerTurn.prev(); else readerTurn.next();
}, true);
// 浏览器侧键导航由 auxclick 触发；部分内核在 mouseup 就执行，两个都拦
for (const type of ['auxclick', 'mouseup']) {
  window.addEventListener(type, (e) => {
    if (!sideTarget(e)) return;
    e.preventDefault(); e.stopPropagation();
  }, true);
}

const LAYOUT_DEFAULTS = {
  // 默认按「标准」排版：疏朗的行距 + 宋体细笔画会显得正文发淡，收紧到接近 reader 容器的观感
  desktop: { font: 19, line: 1.95, space: 0.03, width: 820, preset: 'normal' },
  mobile: { font: 17, line: 1.9, space: 0.02, width: 820, preset: 'normal' },
};
const PRESETS = {
  compact: { line: 1.75, space: 0.01 },
  normal: { line: 1.95, space: 0.03 },
  loose: { line: 2.15, space: 0.055 },
};
const layoutKey = () => `read-layout:${isPhone() ? 'mobile' : 'desktop'}`;
function readLayout() {
  const dev = isPhone() ? 'mobile' : 'desktop';
  try {
    const saved = JSON.parse(localStorage.getItem(layoutKey()) || 'null');
    if (saved) return { ...LAYOUT_DEFAULTS[dev], ...saved };
    // 桌面首次沿用改造前的全局设置，避免老用户排版被重置
    if (dev === 'desktop') {
      const legacy = JSON.parse(localStorage.getItem('read-layout') || 'null');
      if (legacy) return { ...LAYOUT_DEFAULTS.desktop, ...legacy };
    }
  } catch {}
  return { ...LAYOUT_DEFAULTS[dev] };
}
function saveLayout(patch) {
  const next = { ...readLayout(), ...patch };
  localStorage.setItem(layoutKey(), JSON.stringify(next));
  applySpacing();
  // 页宽/字号变了，正文左右边界跟着变，按钮列立刻重新贴边（读 rect 本身会强制回流，无需等下一帧）
  syncReaderSides();
  return next;
}
function applySpacing() {
  const l = readLayout();
  const root = document.documentElement;
  root.dataset.spacing = l.preset || 'loose';
  root.style.setProperty('--read-line', String(l.line));
  root.style.setProperty('--read-space', l.space + 'em');
  root.style.setProperty('--reader-width', l.width + 'px');
  root.style.setProperty('--read-font', l.font + 'px');
  // 字号/行距变了会改变每章页数：让分页控制器重新测量并定位到当前页
  if (flipPager) setTimeout(() => { if (flipPager) flipPager.measure(); }, 60);
}
// 桌面阅读按钮列贴着正文两侧空白；空白不够时退回标题下的横排工具栏
function syncReaderSides() {
  const reader = document.querySelector('.reader');
  const sides = document.querySelector('.reader-sides');
  if (!reader || !sides) return;
  const r = reader.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const root = document.documentElement;
  root.style.setProperty('--reader-left', Math.round(r.left) + 'px');
  root.style.setProperty('--reader-right', Math.round(vw - r.right) + 'px');
  // 面板打开时冻结它的定位：页宽滑块的位移会改变正文边界，面板跟着跑会让滑块在指针下反复变值
  const panel = document.getElementById('layout-panel');
  if (!panel || !panel.classList.contains('open')) {
    root.style.setProperty('--layout-panel-right', Math.round(vw - r.right) + 'px');
  }
  const narrow = r.left < 96 || (vw - r.right) < 96;
  sides.classList.toggle('compact', narrow);
  const tb = document.getElementById('reader-toolbar');
  if (tb) tb.style.display = narrow ? 'flex' : '';
}
// 面板打开的一瞬间定好位置，之后拖页宽不再跟着正文边界移动
function placeLayoutPanel() {
  const reader = document.querySelector('.reader');
  if (!reader) return;
  const r = reader.getBoundingClientRect();
  document.documentElement.style.setProperty('--layout-panel-right',
    Math.round(document.documentElement.clientWidth - r.right) + 'px');
}
// 拖动窗口跨过断点时，切换到对应设备的那套排版
let layoutRz;
window.addEventListener('resize', () => {
  clearTimeout(layoutRz);
  layoutRz = setTimeout(() => {
    applySpacing();
    fitWrappedTitles();
    syncReaderSides();
    placeLayoutPanel();
    const l = readLayout();
    const pairs = [['lp-font', 'font'], ['lp-line', 'line'], ['lp-space', 'space'], ['lp-width', 'width']];
    pairs.forEach(([id, k]) => { const el = document.getElementById(id); if (el) el.value = l[k]; });
  }, 180);
});

// ---------- 路由 ----------
function route() {
  applyTheme(); applySpacing();
  clearKeyHandler();
  const hash = location.hash.slice(1) || '/shelf';
  const parts = hash.split('/').filter(Boolean);
  // 离开书架前先把当前滚动位置记下来（必须在这之后的 scrollTo(0,0) 之前取）
  if (currentPage === 'shelf') shelfScrollY = window.scrollY;
  currentPage = parts[0] || 'shelf';
  // 标签标题：先按路由层级即时设置（详情页/阅读页用本地已知书名兜底，精确名在视图函数里补）
  const LEVEL_TITLE = { shelf: '书架', search: '搜书', sources: '书源', settings: '设置' };
  const bookById = id => (state.books || []).find(x => String(x.id) === String(id));
  if (parts[0] === 'book' && bookById(parts[1])) setPageTitle(bookById(parts[1]).name);
  else if (parts[0] === 'read' && bookById(parts[1])) setPageTitle(bookById(parts[1]).name);
  else setPageTitle(LEVEL_TITLE[parts[0]] || '书架');
  // 沉浸状态只在一次阅读里延续；回到书架/详情就恢复默认，下次打开章节只显示标题，点正文中部再显示工具栏
  if (parts[0] !== 'read') {
    readerZen = false;
    readerTurn = null; // 离开阅读页才停侧键翻页；换章时保留，避免异步渲染空窗期按键丢失
    readerToken++; // 离开阅读页时作废尚未完成的渲染，避免旧章节覆盖新页面
  } else if (!lastRouteWasReader) {
    // 从书架/详情进入阅读页默认沉浸，工具栏点正文中部再显示；换章沿用当前开合状态
    readerZen = true;
  }
  if (activePreview) {
    const stillReading = parts[0] === 'read' && String(parts[1]) === String(activePreview.id);
    if (!stillReading) {
      const p = activePreview;
      activePreview = null;
      sessionStorage.removeItem('ink-preview');
      fetch(`/api/preview/${p.id}/close`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: p.session }), keepalive: true,
      }).catch(() => {});
    }
  }
  // 阅读页→阅读页（换章）：不在这里滚顶。此时屏幕上还是上一章，滚顶会先被看见，
  // 等新章异步渲染完才切换，观感就是「先把本章拉到顶再换章」。交给 viewReader 在新章 DOM 上定位。
  const readerToReader = parts[0] === 'read' && lastRouteWasReader;
  if (!readerToReader) window.scrollTo(0, 0);
  lastRouteWasReader = parts[0] === 'read';
  if (benchEs) { benchEs.close(); benchEs = null; }
  if (parts[0] === 'shelf' || !parts.length) {
    viewShelf();
    // 书架 DOM 建完再回位；下一帧再校正一次，避免封面图尚未撑开高度时滚不到目标位置
    if (shelfScrollY > 0) {
      window.scrollTo(0, shelfScrollY);
      requestAnimationFrame(() => window.scrollTo(0, shelfScrollY));
    }
    return;
  }
  if (parts[0] === 'search') return viewSearch();
  if (parts[0] === 'book') return viewBook(parts[1]);
  if (parts[0] === 'read') return viewReader(parts[1], parts[2]);
  if (parts[0] === 'sources') return viewSources();
  if (parts[0] === 'settings') return viewSettings();
  viewShelf();
}

window.addEventListener('hashchange', route);
route();

// 离线壳：只在 HTTPS/localhost 生效；首次在线打开后，之后断网也能开 App。
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  // 离线时写的进度，回到前台/联网后先回放，再读服务端，避免被旧位置覆盖
  replayProgressOutbox();
  window.addEventListener('online', replayProgressOutbox);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) replayProgressOutbox();
  });
}
