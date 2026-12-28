// DiskForge seeded test home.
// Usage: node tools/seed.mjs <dir> [fileCount]
// Creates thousands of files, exact duplicates, sparse/large files, unicode
// names, an old large file, symlink loops, a cache item, and trash items.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = process.argv[2];
const count = Number(process.argv[3]) || 6000;
if (!root) { console.error('usage: seed.mjs <dir> [count]'); process.exit(2); }
fs.rmSync(root, { recursive: true, force: true });
const mk = p => fs.mkdirSync(path.join(root, p), { recursive: true });
['Documents/reports', 'Downloads', 'Pictures/ünïcodé-写真', 'Music', 'Projects/code',
 '.cache/seedcache', '.cache/thumbnails', '.local/share/Trash/files',
 '.local/share/Trash/info'].forEach(mk);

const exts = ['txt', 'jpg', 'mp4', 'mp3', 'pdf', 'zip', 'js', 'bin'];
const dirs = ['Documents/reports', 'Downloads', 'Pictures/ünïcodé-写真', 'Music', 'Projects/code'];
let total = 0;
for (let i = 0; i < count; i++) {
  const dir = dirs[i % dirs.length];
  const size = 200 + ((i * 7919) % 60000);
  const buf = Buffer.alloc(size, i % 251);
  buf.write(`seed-${i}-`, 0);
  const name = i % 97 === 0 ? `fïle-✓-${i}.${exts[i % exts.length]}`
    : `file-${i}.${exts[i % exts.length]}`;
  fs.writeFileSync(path.join(root, dir, name), buf);
  total += size;
}
// Exact duplicates (3 copies) + same-size different content (must not group).
const dup = crypto.randomBytes(300000);
fs.writeFileSync(path.join(root, 'Documents/dup-a.bin'), dup);
fs.writeFileSync(path.join(root, 'Downloads/dup-b.bin'), dup);
fs.writeFileSync(path.join(root, 'Pictures/ünïcodé-写真/dup-c.bin'), dup);
fs.writeFileSync(path.join(root, 'Documents/same-size-1.bin'), Buffer.alloc(123456, 1));
fs.writeFileSync(path.join(root, 'Documents/same-size-2.bin'), Buffer.alloc(123456, 2));
// Sparse large file (apparent size counts) + old large file.
const sparse = fs.openSync(path.join(root, 'Downloads/sparse-large.img'), 'w');
fs.ftruncateSync(sparse, 64 * 1024 * 1024);
fs.closeSync(sparse);
const oldPath = path.join(root, 'Documents/old-archive.zip');
fs.writeFileSync(oldPath, Buffer.alloc(12 * 1024 * 1024, 9));
const oldDate = new Date(Date.now() - 200 * 24 * 3600 * 1000);
fs.utimesSync(oldPath, oldDate, oldDate);
// Symlink loop + symlink to a file: must never be followed.
try { fs.symlinkSync(root, path.join(root, 'Documents/loop')); } catch {}
mk('Documents/empty-nested/inner');
try { fs.symlinkSync(path.join(root, 'Documents/does-not-exist.bin'),
  path.join(root, 'Documents/broken-link.bin')); } catch {}
try { fs.symlinkSync(path.join(root, 'Documents/dup-a.bin'),
  path.join(root, 'Documents/link-to-dup.bin')); } catch {}
// Cleanup seeds.
fs.writeFileSync(path.join(root, '.cache/seedcache/blob.bin'), Buffer.alloc(500000, 3));
fs.writeFileSync(path.join(root, '.cache/thumbnails/thumb.png'), Buffer.alloc(80000, 4));
fs.writeFileSync(path.join(root, '.local/share/Trash/files/trashed.txt'), 'trashed seed\n');
fs.writeFileSync(path.join(root, '.local/share/Trash/info/trashed.txt.trashinfo'),
  '[Trash Info]\nPath=/seed/trashed.txt\n');
console.log(JSON.stringify({ root, seededFiles: count, approxBytes: total }));
