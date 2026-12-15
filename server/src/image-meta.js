/**
 * 图片头解析：只读文件头拿宽高，不解码像素，几十微秒返回。
 * 找封面的核心痛点是「搜到的图不是竖版封面」——广告横幅、站点 logo、榜单占位图
 * 长度都能过最小体积检查，必须看真实宽高比才能剔掉。
 */

/** @returns {{w:number,h:number,type:string}|null} */
export function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), type: 'png' };
  }
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8), type: 'gif' };
  }
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { w: Math.abs(buf.readInt32LE(18)), h: Math.abs(buf.readInt32LE(22)), type: 'bmp' };
  }
  // WebP：RIFF....WEBP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const fmt = buf.toString('ascii', 12, 16);
    if (fmt === 'VP8 ') {
      return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff, type: 'webp' };
    }
    if (fmt === 'VP8L') {
      const b = buf.readUInt32LE(21);
      return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1, type: 'webp' };
    }
    if (fmt === 'VP8X') {
      return { w: buf.readUIntLE(24, 3) + 1, h: buf.readUIntLE(27, 3) + 1, type: 'webp' };
    }
    return null;
  }
  // JPEG：逐个 marker 跳到 SOFn
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      const isSof = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
      if (isSof) {
        return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5), type: 'jpg' };
      }
      i += 2 + len;
    }
  }
  return null;
}

/**
 * 封面判定：正版封面几乎都是 3:4 竖图（宽高比 0.75），放宽到 0.45~1.1 覆盖方图与宽版。
 * 横幅广告（3:1 以上）、图标、纯色占位图都会被挡在这里。
 */
export function looksLikeCover(buf) {
  if (!buf || buf.length < 2500) return { ok: false, reason: 'too-small' };
  const size = imageSize(buf);
  if (!size || !size.w || !size.h) return { ok: false, reason: 'bad-image' };
  const { w, h } = size;
  if (w < 80 || h < 100) return { ok: false, reason: 'tiny' };
  const ratio = w / h;
  if (ratio > 1.15) return { ok: false, reason: 'landscape', size };
  if (ratio < 0.4) return { ok: false, reason: 'too-tall', size };
  // 像素太少的图放大后必糊，宁缺毋滥
  if (w * h < 30000) return { ok: false, reason: 'low-res', size };
  return { ok: true, size };
}

/** 用户手动指定的封面放宽标准：只挡真正的横幅和图标，不跟用户较劲 */
export function looksLikeUsableImage(buf) {
  if (!buf || buf.length < 800) return { ok: false, reason: 'too-small' };
  const size = imageSize(buf);
  if (!size || !size.w || !size.h) return { ok: false, reason: 'bad-image' };
  if (size.w < 60 || size.h < 60) return { ok: false, reason: 'tiny' };
  if (size.w / size.h > 2.4) return { ok: false, reason: 'landscape', size };
  return { ok: true, size };
}
