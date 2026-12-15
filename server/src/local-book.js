import fs from 'node:fs';
import path from 'node:path';
import iconv from 'iconv-lite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as cheerio from 'cheerio';
import { config } from './config.js';

const execFileAsync = promisify(execFile);

// 中文数字里「两百」「两千」很常见，字符类必须含「两」，否则 200 章以后整段解析不出来
// 标题本身常带「！」「？」「。」（如「第9章 我爱音乐，我也爱你们！」），不能把它们排除在字符类外，
// 否则整行匹配失败、该章正文被并进上一章。
// 副标题可选：很多书（如《捞尸人》）绝大多数章节是纯「第N章」裸编号，无副标题也无尾随空格，
// 旧写法强制要求章号后有「空白+内容」，导致这类书只能解析出末尾带副标题的少数章节。
// 安全：整行锚定 ^...$，正文里「第N章」出现在句中不会被匹配；裸编号靠 anchorOf 的
// 「纯编号占位 + 按出现顺序对齐」区分重号章（如第90章/第90章续）。
const CHAPTER_RE = /^\s*(第\s*[零一二两三四五六七八九十百千万\d]+\s*[章节卷篇部](?:\s+[^\n]{0,60}|[:：][^\n]{0,60})?|[零一二两三四五六七八九十]+\.[\s\S]{0,40}|Chapter\s+\d+[^\n]{0,60}|楔子|序章|尾声|后记|番外[^\n]{0,50})\s*$/i;

function decodeBuffer(buf) {
  // BOM 检测
  if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.toString('utf8').slice(1);
  if (buf[0] === 0xFF && buf[1] === 0xFE) return iconv.decode(buf, 'utf16le');
  if (buf[0] === 0xFE && buf[1] === 0xFF) return iconv.decode(buf, 'utf16be');
  // 严格判定 UTF-8：只有字节序列真正非法时 TextDecoder 才抛错，才回退 GB18030。
  // 不能用 buf.toString('utf8').includes('\uFFFD') 判断——合法 UTF-8 文件正文里也可能
  // 含真实的 U+FFFD 字符（抓取残留），那样会被误判为解码失败、整本按 GB18030 解成乱码。
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { try { return iconv.decode(buf, 'gb18030'); } catch { return buf.toString('utf8'); } }
}

/** 解析 TXT：返回 { name, author, chapters:[{title, content}] } */
export async function parseTxt(filePath, tocRule = '', displayName = '') {
  const buf = fs.readFileSync(filePath);
  const text = decodeBuffer(buf);
  const lines = text.split(/\r?\n/);
  const chapters = [];
  let current = null;
  let customRe = null;
  if (tocRule) { try { customRe = new RegExp(tocRule, 'm'); } catch {} }

  const isChapter = (line) => {
    if (customRe) return customRe.test(line);
    return CHAPTER_RE.test(line) && line.length < 80;
  };

  for (const line of lines) {
    if (isChapter(line)) {
      if (current) chapters.push(current);
      current = { title: line.trim(), content: '' };
    } else if (current) {
      current.content += line + '\n';
    }
  }
  if (current) chapters.push(current);

  // 没识别到章节：按字数切分
  if (chapters.length === 0) {
    const size = 4000;
    for (let i = 0; i < text.length; i += size) {
      chapters.push({ title: `第 ${Math.floor(i / size) + 1} 节`, content: text.slice(i, i + size) });
    }
  }

  const fileName = (displayName || path.basename(filePath)).replace(/\.(txt|epub)$/i, '');
  const m = fileName.match(/[《【]?([^》】]+)[》】]?\s*(?:作者[:：]\s*(.+))?/);
  return {
    name: (m?.[1] || fileName).trim(),
    author: (m?.[2] || '').trim(),
    intro: '',
    chapters,
  };
}

/** 解析 EPUB（依赖系统 unzip，零 Node 依赖） */
export async function parseEpub(filePath, workDir) {
  const tmp = path.join(workDir, `epub_${Date.now()}_${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(tmp, { recursive: true });
  try {
    await execFileAsync('unzip', ['-o', '-q', filePath, '-d', tmp], { timeout: 60000 });
    // OPF
    const containerPath = path.join(tmp, 'META-INF', 'container.xml');
    let opfPath = 'content.opf';
    if (fs.existsSync(containerPath)) {
      const $c = cheerio.load(fs.readFileSync(containerPath, 'utf8'), { xmlMode: true });
      opfPath = $c('rootfile').first().attr('full-path') || opfPath;
    }
    const opf = path.join(tmp, opfPath);
    if (!fs.existsSync(opf)) throw new Error('EPUB 缺少 OPF');
    const $o = cheerio.load(fs.readFileSync(opf, 'utf8'), { xmlMode: true });
    const meta = {};
    $o('metadata > *').each((_, el) => {
      const tag = el.tagName?.toLowerCase().replace(/^dc:/, '');
      if (['title', 'creator', 'description', 'language'].includes(tag)) meta[tag] = cheerio.default(el).text().trim();
    });
    // manifest + spine
    const manifest = {};
    $o('manifest > item').each((_, el) => {
      const $i = cheerio.default(el);
      manifest[$i.attr('id')] = { href: $i.attr('href'), type: $i.attr('media-type') };
    });
    const baseDir = path.dirname(opfPath);
    const chapters = [];
    $o('spine > itemref').each((_, el) => {
      const idref = cheerio.default(el).attr('idref');
      const item = manifest[idref];
      if (!item || !/html|xhtml/i.test(item.type || '')) return;
      const htmlPath = path.join(tmp, baseDir, decodeURIComponent(item.href));
      if (!fs.existsSync(htmlPath)) return;
      const $h = cheerio.load(fs.readFileSync(htmlPath, 'utf8'));
      $h('script,style').remove();
      chapters.push({
        title: $h('title').text().trim() || `第 ${chapters.length + 1} 章`,
        content: $h('body').html() || '',
      });
    });
    return {
      name: meta.title || path.basename(filePath, '.epub'),
      author: meta.creator || '',
      intro: meta.description || '',
      chapters,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export async function parseLocalBook(filePath, tocRule = '', forcedExt = '', displayName = '') {
  const ext = (forcedExt || path.extname(filePath)).toLowerCase();
  if (ext === '.epub') return parseEpub(filePath, config.cacheDir);
  if (ext === '.txt') return parseTxt(filePath, tocRule, displayName);
  throw new Error('仅支持 TXT / EPUB');
}
