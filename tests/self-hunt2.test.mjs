import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const scan = require('../scan.js');
const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
const app = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const rust = fs.readFileSync(new URL('../rust/src/main.rs', import.meta.url), 'utf8');
const scanSrc = fs.readFileSync(new URL('../scan.js', import.meta.url), 'utf8');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'df-hunt2-'));

test('hunt2: cleanup dedupe normalizes spelling variants', () => {
  const items = core.dedupeCleanItems([
    { path: '/home/u/.cache/a/', bytes: 5 },
    { path: '/home/u/.cache//a', bytes: 5 },
    { path: '/home/u/.cache/a/b', bytes: 5 },
    { path: '/home/u/.cache/./c', bytes: 5 },
  ]);
  assert.deepEqual(items.map(i => i.path),
    ['/home/u/.cache/a', '/home/u/.cache/c']);
});

test('hunt2: lsblk flatten cap cannot be bypassed by one huge array', () => {
  const many = { blockdevices: Array.from({ length: 5000 }, (_, i) =>
    ({ name: 'd' + i, path: '/dev/sd' + i, type: 'disk', size: 1 })) };
  assert.equal(core.flattenLsblk(JSON.stringify(many)).length, 512);
});

test('hunt2: analyze topLevel includes folder ranked below top 40', async () => {
  const root = tmp();
  try {
    for (let i = 0; i < 50; i++) {
      const d = path.join(root, 'big', 'n' + i);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'f.bin'), Buffer.alloc(10000 - i));
    }
    fs.mkdirSync(path.join(root, 'small'));
    fs.writeFileSync(path.join(root, 'small', 'f.bin'), Buffer.alloc(10));
    const r = await scan.analyze(root);
    assert.ok(r.topLevel.some(f => f.label === 'small'), JSON.stringify(r.topLevel));
    assert.ok(r.topLevel.some(f => f.label === 'big'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('hunt2: dupes and dirSize cancel inside one huge directory', async () => {
  const root = tmp();
  try {
    for (let i = 0; i < 200; i++)
      fs.writeFileSync(path.join(root, 'f' + i + '.bin'), Buffer.alloc(2048, i % 7));
    const flip = () => { let n = 0; return { get cancelled() { return ++n > 5; } }; };
    const d = await scan.findDuplicates(root, { token: flip() });
    assert.equal(d.cancelled, true);
    const s = await scan.dirSize(root, flip());
    assert.ok(s.files < 200, 'dirSize stopped early: ' + s.files);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('hunt2: entry caps and pseudo-fs prune in both engines', () => {
  assert.match(scanSrc, /MAX_ENTRIES = 1000000/);
  assert.match(scanSrc, /PSEUDO_DIRS/);
  assert.match(rust, /entries_seen > 1_000_000/);
  assert.match(rust, /Path::new\("\/proc"\)/);
  assert.match(rust, /symlink_metadata\(p\)/); // hash identity pin
});

test('hunt2: main false-success and plan-identity pins', () => {
  assert.match(main, /Tool output too large/);
  assert.match(main, /Filesystem listing is not available/);
  assert.match(main, /i\.realPath = await fsp\.realpath/);
  assert.match(main, /realTarget !== item\.realPath/);
  assert.match(main, /Refused mounted filesystem/);
  assert.match(main, /i\.label = path\.basename/);
  assert.match(main, /Benchmark read-back was incomplete/);
  assert.match(main, /stAfter\.ino !== st\.ino/);
  assert.match(main, /c\.totalItems = c\.items\.length/);
});

test('hunt2: renderer empty-trash batch, orphan info, modal focus trap', () => {
  assert.match(app, /slice\(0, 20000\)/);
  assert.match(app, /categories\.find\(c => c\.id === 'trash'\)/);
  assert.match(app, /e\.key === 'Tab'/);
});
