import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const core = require('../core.js');
const scan = require('../scan.js');
const { installBackLaw } = require('../back-law.js');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'df-selfhunt-'));

test('self-hunt: removable media mounted at a system location is never eligible', () => {
  const base = { path: '/dev/sdb1', type: 'part', removable: true, hotplug: true };
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '/var' }), false);
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '/home/user/data' }), false);
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '/' }), false);
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '/media/user/USB' }), true);
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '/run/media/user/USB' }), true);
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '' }), true);
  assert.equal(core.isRemovableMedia({ ...base, removable: false, hotplug: false, mountpoint: '' }), false);
  assert.equal(core.validateDevicePath('/dev/./sda'), false);
  assert.equal(core.validateDevicePath('/dev//sda'), false);
  assert.equal(core.validateDevicePath('/dev/disk/by-id/usb-x'), true);
});

test('self-hunt: df rows with non-finite used/avail are dropped, never NaN percent', () => {
  const rows = core.parseDf(`Filesystem Type 1-blocks Used Available Capacity Mounted on
/dev/sda ext4 1000 NaN 500 50% /
/dev/sdb ext4 1000 500 -1 50% /data
/dev/sdc ext4 1000 500 500 50% /ok`);
  assert.deepEqual(rows.map(r => r.mount), ['/ok']);
  assert.ok(Number.isFinite(rows[0].percent));
});

test('self-hunt: depth cap is flagged truncated in Node and Rust, not silent', async () => {
  const dir = tmp();
  try {
    let deep = dir;
    for (let i = 0; i < 45; i++) { deep = path.join(deep, 'd' + i); fs.mkdirSync(deep); }
    fs.writeFileSync(path.join(deep, 'deep.bin'), Buffer.alloc(1234));
    fs.writeFileSync(path.join(dir, 'top.bin'), Buffer.alloc(100));
    const node = await scan.analyze(dir);
    assert.equal(node.truncated, true);
    const dupes = await scan.findDuplicates(dir, { minSize: 1 });
    assert.equal(dupes.truncated, true);
    const rust = spawnSync(path.join(root, 'bin/diskforge-scan'),
      ['analyze', dir, '300000'], { encoding: 'utf8' });
    const result = JSON.parse(rust.stdout.trim().split('\n').pop());
    assert.equal(result.truncated, true);
    assert.equal(result.totalBytes, node.totalBytes);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('self-hunt: hard links counted once and never false duplicate reclaimable', async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(5000, 7));
    fs.linkSync(path.join(dir, 'a.bin'), path.join(dir, 'b.bin'));
    const node = await scan.analyze(dir);
    assert.equal(node.fileCount, 1);
    assert.equal(node.totalBytes, 5000);
    assert.equal(node.hardlinks, 1);
    const dupes = await scan.findDuplicates(dir, { minSize: 1024 });
    assert.equal(dupes.groups.length, 0);
    assert.equal(dupes.reclaimable, 0);
    const rust = spawnSync(path.join(root, 'bin/diskforge-scan'),
      ['dupes', dir, '1024', '200000'], { encoding: 'utf8' });
    const result = JSON.parse(rust.stdout.trim().split('\n').pop());
    assert.equal(result.groups.length, 0);
    assert.equal(result.totalGroups, 0);
    assert.equal(result.groupsTruncated, false);
    const size = await scan.dirSize(dir);
    assert.equal(size.bytes, 5000);
    assert.equal(size.files, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('self-hunt: dirSize and Rust sizes refuse a symlinked root', async () => {
  const dir = tmp();
  const outside = tmp();
  try {
    fs.writeFileSync(path.join(outside, 'x.txt'), '12345');
    fs.symlinkSync(outside, path.join(dir, 'linkdir'));
    const node = await scan.dirSize(path.join(dir, 'linkdir'));
    assert.deepEqual([node.bytes, node.files, node.errors], [0, 0, 1]);
    const rust = spawnSync(path.join(root, 'bin/diskforge-scan'),
      ['sizes', path.join(dir, 'linkdir')], { encoding: 'utf8' });
    const row = JSON.parse(rust.stdout.trim());
    assert.deepEqual([row.bytes, row.files, row.errors], [0, 0, 1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('self-hunt: duplicate group path list capped, count/reclaimable cover all', () => {
  const files = Array.from({ length: 150 }, (_, i) =>
    ({ path: '/f' + i, size: 100, hash: 'h' }));
  const groups = core.duplicateGroups(files, 1);
  assert.equal(groups[0].paths.length, 100);
  assert.equal(groups[0].pathsTruncated, true);
  assert.equal(groups[0].count, 150);
  assert.equal(groups[0].reclaimable, 14900);
});

test('self-hunt: cleanup plan dedupe drops duplicates, descendants, spoofed bytes', () => {
  const items = core.dedupeCleanItems([
    { label: 'a', path: '/home/u/.cache/a', bytes: 999999999 },
    { label: 'a again', path: '/home/u/.cache/a', bytes: 5 },
    { label: 'child', path: '/home/u/.cache/a/inner', bytes: 5 },
    { label: 'neg', path: '/home/u/.cache/b', bytes: -10 },
    { label: 'inf', path: '/home/u/.cache/c', bytes: Infinity },
  ]);
  assert.deepEqual(items.map(i => i.path),
    ['/home/u/.cache/a', '/home/u/.cache/b', '/home/u/.cache/c']);
  assert.equal(items[1].bytes, 0);
  assert.equal(items[2].bytes, 0);
});

test('self-hunt: back-law state channel runs the sender guard', () => {
  const handlers = {};
  installBackLaw({
    app: {}, dialog: {}, appName: 'DiskForge',
    ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
    senderGuard: () => { throw new Error('Blocked sender'); },
  });
  assert.throws(() => handlers['back-law:state']({}, { dirty: true }), /Blocked sender/);
});

test('self-hunt: main-process identity, freshness, and false-success pins', () => {
  const main = read('main.js');
  // Cleanup sizes/identity from disk, plan pinned by dev+ino, rm of real path.
  assert.match(main, /dedupeCleanItems/);
  assert.match(main, /clean\[idx\]\.dev = st\.dev/);
  assert.match(main, /st\.dev !== item\.dev \|\| st\.ino !== item\.ino/);
  assert.match(main, /fsp\.rm\(realTarget/);
  assert.match(main, /cleanRootChildren/);
  assert.match(main, /items\.length > 20000/);
  // Trash-duplicate re-verifies hash and a surviving sibling copy.
  assert.match(main, /scan\.hashFile\(real\) !== known\.hash/);
  assert.match(main, /No other identical copy still exists/);
  assert.match(main, /lastDupePaths = new Map\(\); \/\/ only the latest scan/);
  // Mount/SMART never act on a stale device list.
  assert.ok((main.match(/await devices\(\); \/\/ (device paths|never act)/g) || []).length >= 2);
  // Strict IPC sender guard: own window, main frame, own index page.
  assert.match(main, /event\.sender !== win\.webContents/);
  assert.match(main, /frame !== event\.sender\.mainFrame/);
  assert.match(main, /senderGuard: guard/);
  // Benchmark: partial writes looped, handle closed, stale temp swept.
  assert.match(main, /bytesWritten/);
  assert.match(main, /sweepStaleBenchFiles/);
  // openPath error string is not swallowed as success.
  assert.match(main, /const err = await shell\.openPath\(real\)/);
  assert.match(main, /const err = await shell\.openPath\(HOME\)/);
  // Overview home filesystem is the longest matching mount prefix.
  assert.match(main, /b\.mount\.length - a\.mount\.length/);
});

test('self-hunt: renderer stale-result, modal, and selection pins', () => {
  const app = read('app.js');
  assert.match(app, /let viewGen = 0/);
  assert.ok((app.match(/if \(gen !== viewGen\) return;/g) || []).length >= 8);
  assert.match(app, /if \(root\.firstChild\) return Promise\.resolve\(false\)/);
  assert.match(app, /cleanupChecked/);
  assert.match(app, /jobSelections/);
  assert.match(app, /diskforge-reduce-motion/);
  assert.match(app, /A disk job is running\. Cancel it or wait/);
  assert.match(app, /if \(current === 'cleanup'\) viewCleanup\(\)/);
  assert.match(app, /if \(current === 'devices'\) viewDevices\(\)/);
  assert.match(app, /pathsTruncated/);
});

test('self-hunt: lockfile, CI, gitignore, Cargo version aligned', () => {
  const lock = JSON.parse(read('package-lock.json'));
  const pkg = JSON.parse(read('package.json'));
  assert.equal(lock.version, pkg.version);
  assert.ok(lock.packages['node_modules/electron'].version);
  assert.match(read('.github/workflows/test.yml'), /npm ci/);
  assert.match(read('.gitignore'), /^release\/$/m);
  assert.match(read('.gitignore'), /^\.build-tmp\/$/m);
  assert.match(read('rust/Cargo.toml'), new RegExp('version = "' + pkg.version + '"'));
});
