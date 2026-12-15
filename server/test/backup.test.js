// tar/gzip 打包器回归测试：确保导出的备份包能被标准 tar 解出原内容。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { tarHeader, packTarGz } from '../src/backup.js';

test('tar 头：512 字节、文件名与大小正确、校验和有效', () => {
  const h = tarHeader('inkreader.db', 12345, 1700000000000);
  assert.equal(h.length, 512);
  assert.equal(h.toString('utf8', 0, 100).replace(/\0.*$/, ''), 'inkreader.db');
  assert.equal(h.toString('ascii', 156, 157), '0');
  assert.equal(h.toString('ascii', 257, 263), 'ustar\0');
  const stored = parseInt(h.toString('ascii', 148, 154).trim(), 8);
  let sum = 0;
  const copy = Buffer.from(h);
  copy.fill(0x20, 148, 156);
  for (const b of copy) sum += b;
  assert.equal(stored, sum);
});

test('tar.gz 解包：多文件内容一致、补齐字节正确', () => {
  const files = [
    { name: 'inkreader.db', data: Buffer.from('fake-sqlite-bytes') },
    { name: 'covers/abc.jpg', data: Buffer.from([1, 2, 3, 4]) },
    { name: 'BACKUP-INFO.txt', data: Buffer.from('墨阅备份') },
  ];
  const gz = packTarGz(files);
  const tar = zlib.gunzipSync(gz);
  assert.equal(tar.length % 512, 0);

  const out = [];
  let off = 0;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every(b => b === 0)) break;
    const name = h.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const size = parseInt(h.toString('ascii', 124, 135).trim(), 8);
    const data = tar.subarray(off + 512, off + 512 + size);
    out.push({ name, text: data.toString('utf8') });
    off += 512 + size + ((512 - (size % 512)) % 512);
  }
  assert.deepEqual(out.map(f => f.name), files.map(f => f.name));
  assert.deepEqual(out.map(f => f.text), files.map(f => f.data.toString('utf8')));
});
