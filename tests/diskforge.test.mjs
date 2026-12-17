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
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = '/home/tester';
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('formatBytes, percent, bands', () => {
  assert.equal(core.formatBytes(0), '0 B');
  assert.equal(core.formatBytes(1536), '1.5 KB');
  assert.equal(core.formatBytes(-1), '0 B');
  assert.equal(core.formatBytes(NaN), '0 B');
  assert.equal(core.percent(50, 200), 25);
  assert.equal(core.percent(300, 200), 100);
  assert.equal(core.percent(1, 0), 0);
  assert.equal(core.usageBand(96), 'Critical');
  assert.equal(core.usageBand(86), 'High');
  assert.equal(core.usageBand(71), 'Moderate');
  assert.equal(core.usageBand(10), 'Healthy');
});

test('df parsing keeps real filesystems, drops pseudo and snap mounts', () => {
  const text = `Filesystem     Type      1-blocks        Used   Available Capacity Mounted on
/dev/sda2      ext4    100000000000 40000000000 60000000000      40% /
tmpfs          tmpfs      1000000000      100000   999900000       1% /run
/dev/sdb1      vfat      32000000000  1000000000 31000000000       4% /media/tester/USB STICK
/dev/loop3     squashfs     1000000     1000000           0     100% /snap/core/123
overlay        overlay   8000000000  1000000000  7000000000      13% /var/lib/docker
garbage line`;
  const rows = core.parseDf(text);
  assert.deepEqual(rows.map(r => r.mount), ['/', '/media/tester/USB STICK', '/var/lib/docker']);
  assert.equal(rows[0].fstype, 'ext4');
  assert.equal(rows[0].percent, 40);
  assert.equal(rows[1].avail, 31000000000);
  assert.deepEqual(core.parseDf(''), []);
  assert.deepEqual(core.parseDf(null), []);
});

test('inode parsing and merge, unreported stays null', () => {
  const map = core.parseDfInodes(`Filesystem      Inodes  IUsed   IFree IUse% Mounted on
/dev/sda2      6000000 500000 5500000     9% /
overlay              0      0       0     - /var/lib/docker`);
  assert.equal(map['/'].inodePercent, 8.3);
  const merged = core.mergeInodes(
    [{ mount: '/' }, { mount: '/missing' }], map);
  assert.equal(merged[0].inodesUsed, 500000);
  assert.equal(merged[1].inodePercent, null);
});

test('lsblk flattening validates devices and keeps hierarchy', () => {
  const json = JSON.stringify({ blockdevices: [
    { name: 'sda', path: '/dev/sda', size: 500000000000, type: 'disk', fstype: null,
      mountpoint: null, model: 'Example SSD', rota: false, tran: 'sata', label: null,
      rm: false, hotplug: false, children: [
        { name: 'sda1', path: '/dev/sda1', size: 100000000000, type: 'part',
          fstype: 'ext4', mountpoint: '/', rota: false, tran: 'sata' }] },
    { name: 'evil', path: '/dev/../etc/passwd', size: 'x', type: 'disk' },
    { name: 'sdb1', path: '/dev/sdb1', size: 32000000000, type: 'part', fstype: 'vfat',
      mountpoint: '/media/tester/USB', rota: true, tran: 'usb', rm: true, hotplug: true },
  ] });
  const rows = core.flattenLsblk(json);
  assert.equal(rows.length, 4);
  assert.equal(rows[1].depth, 1);
  assert.equal(rows[1].parent, 'sda');
  assert.equal(rows[2].path, '');
  assert.equal(rows[2].size, 0);
  assert.ok(core.isRemovableMedia(rows[3]));
  assert.ok(!core.isRemovableMedia(rows[1])); // root partition never removable here
  assert.ok(!core.isRemovableMedia(rows[0]));
  assert.deepEqual(core.flattenLsblk('not json'), []);
  assert.deepEqual(core.flattenLsblk(null), []);
  assert.ok(core.validateDevicePath('/dev/nvme0n1p2'));
  assert.ok(!core.validateDevicePath('/dev/sda; rm -rf /'));
  assert.ok(!core.validateDevicePath('sda'));
  assert.ok(!core.validateDevicePath('/dev/'));
});

test('SMART parsing extracts only present fields, never invents', () => {
  const ata = JSON.stringify({
    smart_status: { passed: true }, temperature: { current: 38 },
    power_on_time: { hours: 12000 }, power_cycle_count: 400,
    model_name: 'Example Drive',
    ata_smart_attributes: { table: [
      { id: 5, raw: { value: 0 } }, { id: 197, raw: { value: 2 } }] },
  });
  const p = core.parseSmart(ata);
  assert.equal(p.available, true);
  assert.equal(p.health, 'Passed');
  assert.equal(p.tempC, 38);
  assert.equal(p.reallocated, 0);
  assert.equal(p.pending, 2);
  const nvme = core.parseSmart(JSON.stringify({
    smart_status: { passed: false },
    nvme_smart_health_information_log: { percentage_used: 12, available_spare: 100 } }));
  assert.equal(nvme.health, 'Failed');
  assert.equal(nvme.nvmeUsedPercent, 12);
  const empty = core.parseSmart(JSON.stringify({
    smartctl: { messages: [{ string: 'Permission denied' }] } }));
  assert.equal(empty.available, false);
  assert.equal(empty.messages[0], 'Permission denied');
  assert.equal(core.parseSmart('nope'), null);
  assert.equal(core.parseSmart(null), null);
});

test('cleanup allowlist blocks traversal, roots, documents, hostile input', () => {
  assert.ok(core.isSafeCleanTarget(HOME, HOME + '/.cache/mozilla'));
  assert.ok(core.isSafeCleanTarget(HOME, HOME + '/.cache/thumbnails/normal'));
  assert.ok(core.isSafeCleanTarget(HOME, HOME + '/.local/share/Trash/files/old.txt'));
  assert.ok(core.isSafeCleanTarget(HOME, HOME + '/.local/share/Trash/info/old.txt.trashinfo'));
  assert.ok(!core.isSafeCleanTarget(HOME, HOME));
  assert.ok(!core.isSafeCleanTarget(HOME, '/'));
  assert.ok(!core.isSafeCleanTarget(HOME, HOME + '/.cache'));
  assert.ok(!core.isSafeCleanTarget(HOME, HOME + '/.local/share/Trash'));
  assert.ok(!core.isSafeCleanTarget(HOME, HOME + '/.local/share/Trash/files'));
  assert.ok(!core.isSafeCleanTarget(HOME, HOME + '/Documents/important.txt'));
  assert.ok(!core.isSafeCleanTarget(HOME, HOME + '/.cache/../../etc/passwd'));
  assert.ok(!core.isSafeCleanTarget(HOME, HOME + '/.cache2/evil'));
  assert.ok(!core.isSafeCleanTarget(HOME, '/etc/passwd'));
  assert.ok(!core.isSafeCleanTarget(HOME, 'relative/.cache/x'));
  assert.ok(!core.isSafeCleanTarget(HOME, null));
  assert.ok(!core.isSafeCleanTarget(HOME, HOME + '/.cache/x\0y'));
  assert.ok(core.isSafeScanRoot(HOME));
  assert.ok(core.isSafeScanRoot('/media/tester/USB'));
  assert.ok(!core.isSafeScanRoot('/proc'));
  assert.ok(!core.isSafeScanRoot('/sys/kernel'));
  assert.ok(!core.isSafeScanRoot('relative'));
});

test('categories, extensions, treemap area proportionality', () => {
  assert.equal(core.categoryForName('photo.JPG'), 'Images');
  assert.equal(core.categoryForName('movie.mkv'), 'Video');
  assert.equal(core.categoryForName('archive.tar.gz'), 'Archives');
  assert.equal(core.categoryForName('.bashrc'), 'Other');
  assert.equal(core.categoryForName('noext'), 'Other');
  assert.equal(core.extensionOf('a.tar.gz'), 'gz');
  assert.equal(core.extensionOf('.hidden'), '(none)');
  const rects = core.treemapLayout([
    { label: 'a', bytes: 50 }, { label: 'b', bytes: 30 },
    { label: 'c', bytes: 20 }, { label: 'zero', bytes: 0 }]);
  assert.equal(rects.length, 3);
  const area = rects.reduce((s, r) => s + r.w * r.h, 0);
  assert.ok(Math.abs(area - 1) < 1e-9);
  for (const r of rects) assert.ok(Math.abs(r.w * r.h - r.share) < 1e-9);
  assert.deepEqual(core.treemapLayout([]), []);
});

test('duplicate grouping: hash+size, reclaimable, dedupe paths', () => {
  const groups = core.duplicateGroups([
    { path: '/a', size: 100, hash: 'h1' }, { path: '/b', size: 100, hash: 'h1' },
    { path: '/c', size: 100, hash: 'h1' }, { path: '/d', size: 100, hash: 'h2' },
    { path: '/e', size: 50, hash: 'h3' }, { path: '/e', size: 50, hash: 'h3' },
    { path: '/f', size: 10, hash: 'h4' }, { path: '/g', size: 10, hash: 'h4' },
  ], 50);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 3);
  assert.equal(groups[0].reclaimable, 200);
  assert.deepEqual(core.duplicateGroups(null), []);
  const stats = core.benchmarkStats(128 * 1024 * 1024, 1000, 500);
  assert.equal(stats.writeMBs, 128);
  assert.equal(stats.readMBs, 256);
});

function seedTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-test-'));
  fs.mkdirSync(path.join(dir, 'sub/ünïcodé'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(5000, 7));
  fs.writeFileSync(path.join(dir, 'sub/b.bin'), Buffer.alloc(5000, 7));
  fs.writeFileSync(path.join(dir, 'sub/same-size.bin'), Buffer.alloc(5000, 8));
  fs.writeFileSync(path.join(dir, 'photo.jpg'), Buffer.alloc(2000, 1));
  const old = path.join(dir, 'old.zip');
  fs.writeFileSync(old, Buffer.alloc(11 * 1024 * 1024, 9));
  const past = new Date(Date.now() - 200 * 24 * 3600 * 1000);
  fs.utimesSync(old, past, past);
  try { fs.symlinkSync(dir, path.join(dir, 'loop')); } catch {}
  try { fs.symlinkSync(path.join(dir, 'a.bin'), path.join(dir, 'link.bin')); } catch {}
  return dir;
}

test('node analyze: totals, symlinks not followed, old-large, categories', async () => {
  const dir = seedTree();
  try {
    const r = await scan.analyze(dir);
    assert.equal(r.cancelled, false);
    assert.equal(r.fileCount, 5);
    assert.equal(r.totalBytes, 5000 * 3 + 2000 + 11 * 1024 * 1024);
    assert.equal(r.symlinks, 2);
    assert.equal(r.largestFiles[0].path, path.join(dir, 'old.zip'));
    assert.equal(r.oldLargeFiles.length, 1);
    assert.ok(r.byCategory.some(c => c.label === 'Images' && c.bytes === 2000));
    assert.ok(r.topLevel.some(f => f.label === 'sub'));
    const cancelled = await scan.analyze(dir, { token: { cancelled: true } });
    assert.equal(cancelled.cancelled, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('node duplicates: exact hash groups only, cancel works', async () => {
  const dir = seedTree();
  try {
    const r = await scan.findDuplicates(dir, { minSize: 1024 });
    assert.equal(r.groups.length, 1);
    assert.equal(r.groups[0].count, 2);
    assert.equal(r.reclaimable, 5000);
    assert.ok(!r.groups[0].paths.some(p => p.includes('same-size')));
    assert.ok(!r.groups[0].paths.some(p => p.includes('link.bin')));
    const cancelled = await scan.findDuplicates(dir,
      { minSize: 1024, token: { cancelled: true } });
    assert.equal(cancelled.cancelled, true);
    const size = await scan.dirSize(dir);
    assert.equal(size.files, 5);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rust helper agrees with node on seeded tree', async () => {
  const bin = path.join(root, 'bin/diskforge-scan');
  assert.ok(fs.existsSync(bin), 'rust helper must be built');
  const dir = seedTree();
  try {
    const run = args => {
      const r = spawnSync(bin, args, { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim().split('\n').map(l => JSON.parse(l))
        .find(l => l.type === 'result');
    };
    const rustA = run(['analyze', dir, '300000']);
    const nodeA = await scan.analyze(dir);
    assert.equal(rustA.totalBytes, nodeA.totalBytes);
    assert.equal(rustA.fileCount, nodeA.fileCount);
    assert.equal(rustA.symlinks, nodeA.symlinks);
    const rustD = run(['dupes', dir, '1024', '200000']);
    const nodeD = await scan.findDuplicates(dir, { minSize: 1024 });
    assert.equal(rustD.groups.length, nodeD.groups.length);
    assert.equal(rustD.groups[0].hash, nodeD.groups[0].hash);
    assert.equal(rustD.reclaimable, nodeD.reclaimable);
    const sizes = spawnSync(bin, ['sizes', dir], { encoding: 'utf8' });
    assert.equal(JSON.parse(sizes.stdout.trim()).bytes, nodeA.totalBytes);
    // Hostile arguments are paths, never shell.
    const hostile = spawnSync(bin, ['analyze', '/nonexistent; rm -rf /', '10'],
      { encoding: 'utf8' });
    assert.equal(hostile.status, 0);
    assert.ok(hostile.stdout.includes('"fileCount":0'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('static security and product rules', () => {
  const main = read('main.js'), app = read('app.js'), index = read('index.html');
  const preload = read('preload.js'), pkg = JSON.parse(read('package.json'));
  assert.ok(main.includes('contextIsolation: true'));
  assert.ok(main.includes('sandbox: true'));
  assert.ok(main.includes('nodeIntegration: false'));
  assert.ok(!/shell\s*:\s*true/.test(main), 'no shell spawning');
  assert.ok(!main.includes('exec('), 'no exec');
  assert.ok(main.includes("setWindowOpenHandler"));
  assert.ok(main.includes('isSafeCleanTarget'));
  assert.ok(main.includes('Refused symbolic link'));
  assert.ok(main.includes('5 * 60 * 1000'), 'expiring plan');
  assert.ok(main.includes('lastDupePaths'), 'duplicate trash allowlist');
  assert.ok(main.includes('isRemovableMedia'));
  assert.ok(index.includes("connect-src 'none'"));
  assert.ok(!/https?:\/\//.test(app.replace('https://github.com/ARJ-CODEX', '')),
    'renderer makes no network references');
  assert.ok(!preload.includes('ipcRenderer.send'), 'invoke-only bridge');
  assert.equal(pkg.author, 'A.R.J');
  assert.equal(pkg.build.productName, 'DiskForge');
  const targets = pkg.build.linux.target.map(t => t.target);
  assert.deepEqual(targets.sort(), ['AppImage', 'deb']);
  assert.ok(read('LICENSE').includes('A.R.J Proprietary License'));
  assert.ok(read('GUIDE.md').length > 1500);
  assert.ok(read('README.md').includes('ARJ-CODEX'));
  assert.ok(fs.existsSync(path.join(root, 'icon-contact-sheet.png')));
  // No competitor or person names in user-visible copy.
  const visible = [app, index, read('guide.js'), read('README.md'), read('GUIDE.md')].join('\n');
  for (const banned of ['Baobab', 'ncdu', 'dupeGuru', 'BleachBit', 'Stacer', 'Czkawka']) {
    assert.ok(!visible.includes(banned), 'no competitor name: ' + banned);
  }
});

/* ---- GameBoost-pattern audit regressions (2026-12-17) ---- */
test('CSP: meters/treemap via data attributes + CSSOM, no inline styles', () => {
  for (const f of ['app.js', 'index.html', 'guide.js']) {
    assert.ok(!read(f).includes('style="'), f + ' must not emit inline style attributes');
  }
  assert.match(read('index.html'), /style-src 'self'/);
  assert.ok(!read('index.html').includes('unsafe-inline'));
  const app = read('app.js');
  assert.match(app, /data-pct=/);
  assert.match(app, /data-x=/);
  assert.match(app, /applyDynamicStyles/);
  assert.match(app, /fill\.style\.width/);
  assert.match(app, /c\.style\.left/);
  const css = read('style.css');
  for (const cls of ['.hero-text', '.h17', '.mt16', '.break-all']) {
    assert.ok(css.includes(cls), 'utility class ' + cls);
  }
});
test('spawn: detached process groups, group kill, exit-grace settle', () => {
  const main = read('main.js');
  assert.ok((main.match(/detached: true/g) || []).length >= 2);
  assert.match(main, /killChildTree\(child, 'SIGKILL'\)/);
  assert.match(main, /watchChildExit\(child/);
  assert.ok(!main.includes('.unref('));
});
test('path guard: .., pseudo-filesystems, symlinked intermediate dir refused', async () => {
  assert.equal(core.isSafeCleanTarget(HOME, HOME + '/.cache/../../etc/passwd'), false);
  assert.equal(core.isSafeCleanTarget(HOME, '/proc/self/mem'), false);
  assert.equal(core.isSafeScanRoot('/proc/self'), false);
  assert.equal(core.isSafeScanRoot(HOME + '/../../proc'), false);
  assert.equal(core.isSafeScanRoot('/sys/kernel'), false);
  assert.equal(core.isSafeScanRoot('/dev/sda'), false);
  const fsp = fs.promises;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'df-path-'));
  try {
    const home = path.join(tmp, 'home'), outside = path.join(tmp, 'outside');
    await fsp.mkdir(home); await fsp.mkdir(outside);
    await fsp.writeFile(path.join(outside, 'evil.txt'), 'x');
    await fsp.symlink(outside, path.join(home, '.cache'));
    const lexical = path.join(home, '.cache', 'evil.txt');
    assert.equal(core.isSafeCleanTarget(home, lexical), true); // lexical check alone is fooled
    const real = await fsp.realpath(lexical);
    const realHome = await fsp.realpath(home);
    assert.equal(core.isSafeCleanTarget(realHome, real), false); // realpath recheck refuses
    assert.match(read('main.js'), /isSafeCleanTarget\(realHome, realTarget\)/);
    assert.match(read('main.js'), /isSafeScanRoot\(root\)/);
  } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
});
