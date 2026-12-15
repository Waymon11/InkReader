// 章内分页翻书引擎（App 壳与手机 web 默认启用，桌面 web 默认滚动，均可手动切换）
// 设计要点：
// 1. 用 CSS 多列把一章正文排成若干「页」，横向 translateX 翻页，带书页过场动画。
// 2. 进度沿用原 0–1 ratio：页号 p ↔ ratio=p/(pages-1)，书签/目录/服务端账本全部兼容。
// 3. 任何布局测量失败（页数为 0 / 尺寸异常）自动退回原生滚动，绝不白屏卡死。
// 4. 编辑态由外部切回滚动模式，contenteditable 不在多列里工作。
const FLIP_KEY = 'ink-flip-mode';

// App 壳（本地代理 127.0.0.1）与手机 web（宽度≤800px）默认翻书；桌面 web 默认滚动。
// 复用 app.js 的 isPhone 判定，保证「手机 web 与 App 体验一致」。手动设置优先。
export function isShell() {
  return location.hostname === '127.0.0.1' || location.hostname === 'localhost';
}
const isPhoneWidth = () => window.matchMedia('(max-width: 800px)').matches;
export function flipEnabled() {
  const saved = localStorage.getItem(FLIP_KEY);
  if (saved === 'on') return true;
  if (saved === 'off') return false;
  return isShell() || isPhoneWidth();
}
export function setFlipMode(on) {
  localStorage.setItem(FLIP_KEY, on ? 'on' : 'off');
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * 创建分页控制器。
 * opts: {
 *   viewer, content,          // #viewer / #content 元素
 *   header,                   // .reader-top 元素
 *   ratio,                    // 初始 0–1
 *   isBlocked(),              // 面板/抽屉/编辑打开时返回 true，禁止翻页
 *   onProgress(ratio),        // 页变化后回调，用于写 sessionStorage + 保存服务端进度
 *   onFlipEdge(dir),          // 翻到首/末页再往外翻的回调（dir=-1 上一章 / 1 下一章），返回 true 表示已处理
 *   onZen(),                  // 翻页后收起工具栏
 * }
 */
export function createFlipPager(opts) {
  const { viewer, content, header } = opts;
  const html = document.documentElement;
  let pages = 1;
  let page = 0;
  let cw = 1;
  let ready = false;
  let destroyed = false;
  let track = null;
  let flipLock = 0;
  let curRatio = clamp(Number(opts.ratio) || 0, 0, 1);
  let touchX = 0, touchY = 0, touchAt = 0;

  // 把 content 包进 track：多列排页在 content 上，translateX 作用在 track 上
  viewer.classList.add('flip-viewport');
  html.classList.add('flip-on');
  track = document.createElement('div');
  track.className = 'flip-track';
  viewer.insertBefore(track, content);
  track.appendChild(content);
  content.classList.add('flip-columns');

  const headerH = () => header ? Math.round(header.getBoundingClientRect().height) : 0;
  const viewportH = () => Math.max(160, window.innerHeight - headerH());

  function measure() {
    if (destroyed) return;
    const h = viewportH();
    cw = Math.max(200, viewer.clientWidth || window.innerWidth);
    html.style.setProperty('--flip-h', h + 'px');
    content.style.columnWidth = cw + 'px';
    content.style.height = h + 'px';
    // 多列排完后 scrollWidth = 列数 × 页宽；取整并兜底
    const raw = content.scrollWidth / cw;
    const next = Number.isFinite(raw) ? Math.max(1, Math.round(raw)) : 1;
    pages = next;
    page = clamp(Math.round(curRatio * (pages - 1)), 0, pages - 1);
    apply();
    ready = true;
  }

  function apply() {
    const x = -page * cw;
    track.style.transform = `translate3d(${x}px,0,0)`;
  }

  function emitProgress() {
    curRatio = pages > 1 ? page / (pages - 1) : 0;
    if (typeof opts.onProgress === 'function') opts.onProgress(curRatio);
  }

  // dir=-1 上一页 / 1 下一页；到边界再往外翻交给 onFlipEdge（翻章）
  function flip(dir) {
    if (destroyed || !ready || (opts.isBlocked && opts.isBlocked())) return false;
    const now = Date.now();
    if (now - flipLock < 260) return false; // 连点防抖，和原阅读页 250ms 一致
    const target = page + dir;
    if (target < 0 || target >= pages) {
      return typeof opts.onFlipEdge === 'function' ? !!opts.onFlipEdge(dir) : false;
    }
    flipLock = now;
    page = target;
    // 过场：给 track 加一个方向性的书页阴影扫过
    track.classList.remove('flip-next', 'flip-prev');
    void track.offsetWidth;
    track.classList.add(dir > 0 ? 'flip-next' : 'flip-prev');
    apply();
    emitProgress();
    if (typeof opts.onZen === 'function') opts.onZen();
    return true;
  }

  function syncFromRatio(ratio) {
    curRatio = clamp(Number(ratio) || 0, 0, 1);
    if (!ready) return;
    page = clamp(Math.round(curRatio * (pages - 1)), 0, pages - 1);
    apply();
  }

  function ratio() { return curRatio; }

  function onTouchStart(e) {
    const t = e.touches && e.touches[0];
    if (!t) return;
    touchX = t.clientX; touchY = t.clientY; touchAt = Date.now();
  }
  function onTouchEnd(e) {
    if (destroyed || !ready) return;
    const t = e.changedTouches && e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - touchX;
    const dy = t.clientY - touchY;
    if (Math.abs(dx) < 44 || Math.abs(dx) < Math.abs(dy) * 1.2) return; // 只认横向滑动
    if (Date.now() - touchAt > 800) return;
    flip(dx < 0 ? 1 : -1);
  }

  // 首帧排页 + 字体/窗口变化重排；两帧兜底应对 WebKit 首次布局未完成
  requestAnimationFrame(() => {
    measure();
    requestAnimationFrame(measure);
  });
  setTimeout(measure, 160);
  const onResize = () => measure();
  window.addEventListener('resize', onResize);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(measure).catch(() => {});
  viewer.addEventListener('touchstart', onTouchStart, { passive: true });
  viewer.addEventListener('touchend', onTouchEnd, { passive: true });

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    window.removeEventListener('resize', onResize);
    viewer.removeEventListener('touchstart', onTouchStart);
    viewer.removeEventListener('touchend', onTouchEnd);
    viewer.classList.remove('flip-viewport');
    html.classList.remove('flip-on');
    if (track) {
      viewer.insertBefore(content, track);
      track.remove();
    }
    content.classList.remove('flip-columns');
    content.style.columnWidth = '';
    content.style.height = '';
  }

  return { flip, measure, syncFromRatio, ratio, destroy, get page() { return page; }, get pages() { return pages; } };
}
