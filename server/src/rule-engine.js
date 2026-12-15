import * as cheerio from 'cheerio';
import vm from 'node:vm';
import iconv from 'iconv-lite';
import { execFileSync } from 'node:child_process';

// Legado 书源常用 java.ajax() 做二次请求（目录 API / 分页续抓）。
// 规则求值在 vm 沙箱里是同步的，用 Node 子进程 fetch + base64 回传实现同步请求；
// 容器里没有 curl，不能依赖外部命令。超时 12s、上限 8MB。
function syncAjax(rawUrl) {
  const s = String(rawUrl || '').trim();
  let url = s, opt = {};
  const m = s.match(/^([\s\S]*?),\s*(\{[\s\S]*\})$/);
  if (m) {
    url = m[1].trim();
    try { opt = JSON.parse(m[2]); } catch {}
  }
  const empty = { code: 0, body: () => '', text: () => '', getBody: () => '', headers: {} };
  if (!/^https?:\/\//i.test(url)) return empty;
  const init = { method: String(opt.method || 'GET').toUpperCase(), headers: opt.headers || {} };
  if (opt.body && init.method !== 'GET') init.body = String(opt.body);
  const script = `const r=await fetch(${JSON.stringify(url)},${JSON.stringify(init)});`
    + `process.stdout.write(Buffer.from(await r.arrayBuffer()).toString('base64'));`;
  let out;
  try {
    out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      maxBuffer: 8 * 1024 * 1024, timeout: 14000, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch { return empty; }
  let buf;
  try { buf = Buffer.from(String(out).trim(), 'base64'); } catch { return empty; }
  let cs = String(opt.charset || '').toLowerCase();
  if (!cs) {
    const ct = String((opt.headers || {})['Content-Type'] || '');
    const hit = ct.match(/charset\s*=\s*([\w-]+)/i);
    cs = hit ? hit[1].toLowerCase() : '';
  }
  let text = cs ? iconv.decode(buf, cs) : buf.toString('utf8');
  if (!cs && text.includes('\uFFFD')) text = iconv.decode(buf, 'gb18030');
  const body = () => text;
  return { code: 200, body, text: body, getBody: body, string: body, headers: {} };
}

// JS 规则里的轻量 KV 存储（对应 Legado 的 java.get/java.put）
const jsStore = new Map();

// cheerio 1.x ESM 无 default 导出；用空实例包装单个元素
const wrapEl = (el) => cheerio.load('')(el);

/**
 * Legado 兼容规则引擎（精简实现）
 * 支持：CSS 选择器 / @属性 / JSONPath / 简单XPath / ##正则替换## / <js>沙箱 / ||多规则回退 / @put @get 变量
 */

function splitRules(rule) {
  if (!rule) return [];
  return String(rule).split('||').map(s => s.trim()).filter(Boolean);
}

function absoluteUrl(href, base) {
  if (!href) return '';
  const s = String(href);
  // Legado 把请求体/请求头写在 URL 后的 ",{...}" 里，不能被 URL 解析破坏
  if (/^https?:\/\/[^\s,]+,\s*\{[\s\S]*\}$/.test(s)) return s;
  try { return new URL(s, base).href; } catch { return s; }
}

/** 极简 JSONPath：$.a.b[0].c / $..name / $.data.list[*].title */
function jsonPath(obj, expr) {
  if (!expr || expr === '$') return [obj];
  const tokens = [];
  const re = /\.([A-Za-z0-9_$-]+)|\[(\*|\d+)\]|\.\.([A-Za-z0-9_$-]+)/g;
  let m;
  while ((m = re.exec(expr)) !== null) {
    if (m[1]) tokens.push({ t: 'key', v: m[1] });
    else if (m[2]) tokens.push({ t: 'idx', v: m[2] === '*' ? '*' : Number(m[2]) });
    else if (m[3]) tokens.push({ t: 'deep', v: m[3] });
  }
  let current = [obj];
  for (const tok of tokens) {
    const next = [];
    for (const c of current) {
      if (c == null) continue;
      if (tok.t === 'key' && typeof c === 'object') {
        if (Array.isArray(c)) { for (const item of c) if (item && item[tok.v] !== undefined) next.push(item[tok.v]); }
        else if (c[tok.v] !== undefined) next.push(c[tok.v]);
      } else if (tok.t === 'idx' && Array.isArray(c)) {
        if (tok.v === '*') next.push(...c);
        else if (c[tok.v] !== undefined) next.push(c[tok.v]);
      } else if (tok.t === 'deep' && typeof c === 'object') {
        const walk = (node) => {
          if (node == null) return;
          if (Array.isArray(node)) { for (const it of node) walk(it); return; }
          if (typeof node === 'object') {
            if (node[tok.v] !== undefined) next.push(node[tok.v]);
            for (const k of Object.keys(node)) walk(node[k]);
          }
        };
        walk(c);
      }
    }
    current = next;
  }
  return current;
}

/** 简单 XPath：//div[@class='x']/a@href —— 覆盖常见书源用法 */
function simpleXPath(dom, expr) {
  const at = expr.lastIndexOf('@');
  let path = at > 0 ? expr.slice(0, at) : expr;
  const attr = at > 0 ? expr.slice(at + 1) : '';
  const useHtml = attr === 'html' || attr === 'textHtml';
  const useText = !attr || attr === 'text';
  const steps = path.split('/').filter(Boolean);
  let nodes = [{ el: dom.root(), isRoot: true }];
  for (const step of steps) {
    if (step === '.') continue;
    const next = [];
    const m = step.match(/^([A-Za-z0-9*-]+)(?:\[@([A-Za-z0-9_-]+)\s*=\s*['"]([^'"]*)['"]\])?$/);
    if (!m) return [];
    const [, tag, attrName, attrVal] = m;
    for (const n of nodes) {
      const el = n.el;
      if (!el) continue;
      let found;
      if (tag === '*') found = n.isRoot ? el.children() : el.find('*');
      else found = n.isRoot ? el.find(tag).addBack(tag) : el.find(tag);
      for (const f of found.toArray()) {
        if (attrName) {
          const $f = wrapEl(f);
          if ($f.attr(attrName) !== attrVal) continue;
        }
        next.push({ el: wrapEl(f), isRoot: false });
      }
    }
    nodes = next;
  }
  const out = [];
  for (const n of nodes) {
    if (attr && !useText && !useHtml) out.push(n.el.attr(attr) || '');
    else if (useHtml) out.push(n.el.html() || '');
    else out.push(n.el.text().trim());
  }
  return out;
}

/** 执行单条规则字符串，返回字符串或数组 */
function evalOne(rule, ctx) {
  if (rule == null || rule === '') return '';
  let expr = String(rule).trim();
  // Legado 新版规则常在 CSS 选择器前加 @css:，等价写法，统一去掉
  expr = expr.replace(/@css:/g, '');
  const vars = ctx.vars || {};

  // @put:name=rule —— 存变量
  const putMatch = expr.match(/^@put:([\w-]+)=(.*)$/s);
  if (putMatch) {
    const val = evalOne(putMatch[2], ctx);
    vars[putMatch[1]] = Array.isArray(val) ? val[0] : val;
    return vars[putMatch[1]] || '';
  }
  // @get:name —— 取变量
  const getMatch = expr.match(/^@get:([\w-]+)/);
  if (getMatch) return vars[getMatch[1]] || '';

  // @js: —— 前半段取出的值作为 result，后半段交给 JS 沙箱处理。
  // 兼容 "@js:func(result)" 与 "css路径@js:func(result)" 两种 Legado 写法。
  const jsAt = expr.indexOf('@js:');
  if (jsAt >= 0) {
    const before = expr.slice(0, jsAt).trim();
    const jsCode = expr.slice(jsAt + 4).trim();
    let base = before ? evalOne(before, ctx) : (ctx.result ?? '');
    if (Array.isArray(base)) base = base[0] ?? '';
    return runJs(jsCode, { ...ctx, result: base });
  }

  // Legado 伪属性规则：直接作用于当前列表项元素（如目录规则的 href / title / text）
  if (ctx.scopeEl) {
    if (expr === 'text' || expr === '@text') return wrapEl(ctx.scopeEl).text().trim();
    if (expr === 'html' || expr === 'textHtml') return wrapEl(ctx.scopeEl).html() || '';
    if (['href', 'src', 'title', 'alt', 'data-original', 'content'].includes(expr)) {
      return wrapEl(ctx.scopeEl).attr(expr) || '';
    }
  }
  // 纯 @属性 才直接取属性；带 ## 的正则链要交给下面的替换分支处理
  if (expr.startsWith('@') && !expr.includes('##') && ctx.scopeEl) return wrapEl(ctx.scopeEl).attr(expr.slice(1)) || '';

  // Legado 模板插值：{{key}} / {{result}} / {{$.json.path}} / {{JS 表达式}}
  // QQ、起点等 JSON API 书源大量用后两种拼详情地址与正文，必须支持。
  const hadTemplate = /\{\{[^}]+\}\}/.test(expr);
  expr = expr.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, inner) => {
    const k = String(inner).trim();
    if (k === 'key') return encodeURIComponent(ctx.key || '');
    if (k === 'result') return String(Array.isArray(ctx.result) ? (ctx.result[0] ?? '') : (ctx.result ?? ''));
    if (k.startsWith('$')) {
      const vals = jsonPath(ctx.json, k);
      return vals.length === 1 ? String(vals[0] ?? '') : vals.map(v => String(v ?? '')).join(',');
    }
    if (/java\.|parseInt|parseFloat|String\(|Number\(|Math\.|match\(|replace\(|\+|\?/.test(k)) {
      return String(runJs(k, ctx) ?? '');
    }
    return _;
  });
  // 纯模板规则插值后就是结果本身，不能再当 CSS 选择器解析
  if (hadTemplate && !expr.includes('{{') && !expr.includes('##') && !/^<js>/i.test(expr)) return expr;

  // <js>...</js> 沙箱执行
  const jsMatch = expr.match(/^<js>([\s\S]*?)<\/js>$/i);
  if (jsMatch) return runJs(jsMatch[1], ctx);

  // 正则替换：兼容两种写法
  //   ① Legado 常见：源规则##正则##替换  /  源规则##正则（省略替换=删除匹配）
  //   ② 本项目兼容：##正则##替换##源规则（源为空则取 result）
  if (expr.includes('##')) {
    const parts = expr.split('##');
    let srcRule, pattern, replacement;
    if (parts[0].trim() === '') {
      pattern = parts[1] ?? ''; replacement = parts[2] ?? ''; srcRule = parts[3] ?? '';
    } else {
      srcRule = parts[0].trim(); pattern = parts[1] ?? ''; replacement = parts[2] ?? '';
    }
    let src;
    if (!srcRule || srcRule === 'text' || srcRule === '@text') {
      src = ctx.scopeEl ? wrapEl(ctx.scopeEl).text().trim() : (ctx.result ?? '');
    } else {
      src = evalOne(srcRule, ctx);
    }
    const arr = Array.isArray(src) ? src : [src];
    return arr.map(s => {
      try { return String(s).replace(new RegExp(pattern, 'g'), replacement); }
      catch { return s; }
    });
  }

  // JSONPath
  if (expr.startsWith('$')) {
    const vals = jsonPath(ctx.json, expr);
    return vals.length === 1 ? vals[0] : vals;
  }

  // XPath
  if (expr.startsWith('//') || /^\.?\//.test(expr)) {
    const vals = simpleXPath(ctx.$, expr);
    return vals.length === 1 ? vals[0] : vals;
  }

  // CSS 选择器：<selector>@<attr>
  const at = expr.lastIndexOf('@');
  let selector = at > 0 ? expr.slice(0, at) : expr;
  let attr = at > 0 ? expr.slice(at + 1) : '';
  if (at > 0 && !['text', 'html', 'textHtml', 'href', 'src', 'content', 'data-original'].includes(attr) && !attr.startsWith('data-')) {
    // 可能是 CSS 里的 @，例如 :not(@x)，按整体处理
    selector = expr; attr = '';
  }
  if (!selector) return '';
  // Legado 序号选择器：a.0@href / div.2@text —— 取第 N 个匹配项
  let eqIdx = null;
  const idxMatch = selector.match(/^(.*)\.(\d+)$/);
  if (idxMatch && idxMatch[1]) { selector = idxMatch[1]; eqIdx = Number(idxMatch[2]); }
  // 完整 URL：直接返回（常见于 {{result}} 拼出的链接），避免被当作 CSS 选择器
  if (/^https?:\/\//i.test(selector)) return selector;
  let nodes;
  try {
    // 元素上下文：从当前元素查后代；文档上下文：全局查询
    if (ctx.scopeEl && ctx.root$) nodes = ctx.root$(ctx.scopeEl).find(selector);
    else nodes = ctx.$(selector);
  } catch { return ''; }
  if (eqIdx !== null) nodes = nodes.eq(eqIdx);
  const out = [];
  nodes.each((_, el) => {
    const $el = wrapEl(el);
    if (!attr || attr === 'text') out.push($el.text().trim());
    else if (attr === 'html' || attr === 'textHtml') out.push($el.html() || '');
    else out.push($el.attr(attr) || '');
  });
  if (out.length === 0) return '';
  if (out.length === 1) return out[0];
  return out;
}

function runJs(code, ctx) {
  const sandbox = {
    result: ctx.result ?? '',
    book: ctx.book ?? {},
    key: ctx.key || '',
    url: ctx.url || '',
    baseUrl: ctx.baseUrl || '',
    java: {
      String: (s) => String(s ?? ''),
      getString: (path) => {
        const vals = jsonPath(ctx.json, path);
        return vals.length === 1 ? String(vals[0] ?? '') : JSON.stringify(vals);
      },
      timeFormat: (ts) => {
        const d = new Date(Number(ts));
        if (Number.isNaN(d.getTime())) return '';
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
      },
      JSON: {
        parse: (s) => { try { return JSON.parse(s); } catch { return null; } },
        toJSONString: (o) => JSON.stringify(o),
      },
      getCookie: () => '',
      ajax: syncAjax,
      getJson: (u) => { try { return JSON.parse(syncAjax(u).body()); } catch { return null; } },
      sleep: () => {},
      get: (k) => jsStore.get(String(k)) ?? null,
      put: (k, v) => { jsStore.set(String(k), String(v ?? '')); },
      strToBytes: (s, enc) => Array.from(iconv.encode(String(s ?? ''), String(enc || 'utf8'))),
      encodeURI: (s) => encodeURIComponent(String(s ?? '')),
      log: () => {},
    },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    // JS 规则常用内置（vm 沙箱需显式注入，否则 parseInt 等未定义导致规则静默失败）
    parseInt, parseFloat, Number, String, Boolean, Math, JSON, Date,
    isNaN, isFinite, encodeURI, encodeURIComponent, decodeURI, decodeURIComponent, RegExp, Array, Object,
  };
  sandbox.globalThis = sandbox;
  try {
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    // 先执行书源自带的 jsLib，让 @js:/<js> 规则能调用其中的自定义函数
    if (ctx.jsLib) {
      try { vm.runInContext(String(ctx.jsLib), context, { timeout: 3000 }); } catch {}
    }
    // 单表达式显式 return；含 return 的按函数体跑；其余按顶层脚本跑，
    // 这样「var a=...; a」这类 Legado 规则能取到最后一行表达式的值。
    let script;
    if (/\breturn\b/.test(code)) script = new vm.Script(`(function(){\n${code}\n})()`);
    else if (/^[^{;]*$/.test(code.trim())) script = new vm.Script(`(function(){return (${code});})()`);
    else script = new vm.Script(code);
    const result = script.runInContext(context, { timeout: 3000 });
    return result === undefined ? sandbox.result : result;
  } catch {
    return ctx.result ?? '';
  }
}

/** 规则链求值：依次尝试 || 规则，取第一个非空结果
 *  all=true 时返回完整数组（正文内容场景），否则取第一个元素（字段场景） */
export function evalRule(rule, ctx, all = false) {
  const whole = String(rule || '').trim();
  // 整段 <js> 规则含换行，不能按链式拆分，否则沙箱拿不到完整脚本
  if (/^<js>[\s\S]*<\/js>$/i.test(whole)) {
    const v = evalOne(whole, ctx);
    return Array.isArray(v) ? (all ? v : (v[0] || '')) : v;
  }
  // Legado 规则链：按换行分为多步，每步结果作为下一步的 result（支持 {{result}} 回填）
  // 带 JSON body/headers 的请求地址跨多行，必须作为一整条规则处理
  const inlineRequest = /^https?:\/\/[^\s,]+,\s*\{[\s\S]*\}$/i.test(whole);
  const chain = inlineRequest ? [whole] : whole.split(/\n+/).map(s => s.trim()).filter(Boolean);
  // 字段规则不要把整页正文当初始值，否则模板没命中时会把 HTML/JSON 原文写进简介或类型
  let result = ctx.chainSeed !== undefined ? ctx.chainSeed : (ctx.result ?? '');
  for (const step of chain) {
    let val = '';
    for (const r of splitRules(step)) {
      const v = evalOne(r, { ...ctx, result });
      if (v !== '' && v !== null && v !== undefined && !(Array.isArray(v) && !v.length)) {
        val = v; break;
      }
    }
    if (val === '' || val === null || val === undefined) continue;
    result = val;
  }
  if (Array.isArray(result)) return all ? result : (result[0] || '');
  return result;
}

/** 解析列表规则，返回元素上下文数组 */
export function evalList(rule, ctx) {
  const whole = String(rule || '').trim();
  // <js> 块里的 || 是 JS 运算符，不能按多规则回退拆开
  const raws = /^<js>[\s\S]*<\/js>/i.test(whole) ? [whole] : splitRules(whole);
  for (const raw of raws) {
    let r = raw.replace(/@css:/g, '');
    let listCtx = ctx;
    // Legado 两段式：<js>先算出 HTML</js>再用 CSS 选择器取列表
    const jsHtml = r.match(/^<js>([\s\S]*?)<\/js>\s*([\s\S]*)$/i);
    if (jsHtml) {
      const html = runJs(jsHtml[1], ctx);
      if (!html) continue;
      listCtx = makeCtx(String(html), ctx.url || '', ctx.key || '', null, ctx.jsLib);
      listCtx.result = String(html);
      r = jsHtml[2].trim() || 'body';
    }
    let nodes = [];
    if (r.startsWith('$')) {
      // $.rows 这类规则取到的是数组本身，要展开成逐项上下文
      const vals = jsonPath(listCtx.json, r).flatMap(v => Array.isArray(v) ? v : [v]);
      nodes = vals.map(v => ({ json: v, $: () => ({ each: () => {} }) }));
      if (nodes.length) return nodes;
    } else if (r.startsWith('//') || /^\.?\//.test(r)) {
      const vals = simpleXPath(listCtx.$, r);
      if (vals.length) return vals.map(v => ({ textValue: v, $: () => wrapEl() }));
    } else {
      try { nodes = listCtx.$(r).toArray(); } catch { nodes = []; }
      if (nodes.length) return nodes.map(el => ({ el, root$: listCtx.$, isElement: true }));
    }
  }
  return [];
}

/** 对列表中的单个元素求值字段规则 */
export function evalField(rule, itemCtx, parentCtx) {
  const ctx = {
    ...parentCtx,
    ...itemCtx,
    result: itemCtx?.result ?? parentCtx.result ?? '',
    chainSeed: itemCtx?.chainSeed ?? parentCtx.chainSeed ?? '',
    $: parentCtx.$,
    root$: itemCtx?.root$ || parentCtx.root$ || parentCtx.$,
    scopeEl: itemCtx?.el || null,
    json: itemCtx?.json !== undefined ? itemCtx.json : parentCtx.json,
  };
  if (itemCtx?.textValue !== undefined) {
    ctx.result = itemCtx.textValue;
    ctx.$ = () => ({ each: () => {}, text: () => itemCtx.textValue, attr: () => '', html: () => '' });
  }
  const val = evalRule(rule, ctx);
  return Array.isArray(val) ? val[0] || '' : val;
}

/** 构造解析上下文 */
export function makeCtx(html, url, key = '', json = null, jsLib = '') {
  const $ = cheerio.load(html || '', { decodeEntities: false });
  return { $, html, url, baseUrl: url, key, json, jsLib: jsLib || '', vars: {}, result: '' };
}

/** 规则调试：返回每一步结果 */
export function debugRule(rule, html, url, key = '') {
  const ctx = makeCtx(html, url, key);
  let json = null;
  try { json = JSON.parse(html); } catch {}
  ctx.json = json;
  const steps = splitRules(rule).map(r => {
    try { return { rule: r, value: evalOne(r, ctx) }; }
    catch (e) { return { rule: r, error: e.message }; }
  });
  return { steps, vars: ctx.vars };
}

export { absoluteUrl, jsonPath, simpleXPath };
