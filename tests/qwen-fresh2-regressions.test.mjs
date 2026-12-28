import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const scan = require('../scan.js');
const root = path.join(import.meta.dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('fresh2 H1: cleanup refuses nested/bind mounts at list, plan, execute', async () => {
  const main = read('main.js');
  assert.match(main, /hasForeignMount\(child\)/);
  assert.match(main, /hasForeignMount\(i\.realPath\)/);
  assert.match(main, /hasForeignMount\(realTarget\)/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mount-'));
  try {
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'f.bin'), 'x');
    assert.equal(await scan.hasForeignMount(dir), false, 'plain tree is mount-free');
    assert.equal(await scan.hasForeignMount(path.join(dir, 'missing')), true,
      'unverifiable tree is refused');
    // A real mount point from mountinfo must be detected.
    const info = fs.readFileSync('/proc/self/mountinfo', 'utf8');
    const mps = info.split('\n').map(l => l.split(' ')[4]).filter(p => p && p !== '/');
    if (mps.length) assert.equal(await scan.hasForeignMount(mps[0]), true,
      'mount point itself detected: ' + mps[0]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('fresh2 M1: snapshot refresh keeps timestamp so history accumulates', () => {
  const DAY = 86400000, now = 100 * DAY;
  const f = used => [{ mount: '/', filesystem: '/dev/sda', fstype: 'ext4',
    total: 1000, used, avail: 1000 - used, inodePercent: 10 }];
  let r = core.appendUsageSnapshot({}, f(100), now);
  // Visit every 5 hours for two days: previously t kept moving and the
  // history stayed at one point forever.
  for (let h = 5; h <= 48; h += 5)
    r = core.appendUsageSnapshot(r.history, f(100 + h), now + h * 3600000);
  const pts = r.history['/'].points;
  assert.ok(pts.length >= 4, 'points accumulated: ' + pts.length);
  assert.equal(pts[0].t, now);
  assert.ok(pts[pts.length - 1].t - pts[0].t >= DAY, 'span at least a day');
});

test('fresh2 M2: analyzing root credits top-level folders for treemap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-root-'));
  try {
    // Simulate root-shaped crediting via a real analyze of a temp root and
    // pin the root-prefix fix; full / scan is exercised in practical test.
    fs.mkdirSync(path.join(dir, 'alpha')); fs.mkdirSync(path.join(dir, 'beta'));
    fs.writeFileSync(path.join(dir, 'alpha', 'a.bin'), Buffer.alloc(3000));
    fs.writeFileSync(path.join(dir, 'beta', 'b.bin'), Buffer.alloc(1000));
    const r = await scan.analyze(dir);
    assert.deepEqual(r.topLevel.map(t => t.label).sort(), ['alpha', 'beta']);
    assert.match(read('scan.js'), /root === path\.sep \? root : root \+ path\.sep/);
    const v = await scan.verifyFinderItem(
      { kind: 'old-file', path: '/etc/hostname', bytes: 1, mtimeMs: 1, dev: 1, ino: 1 }, '/');
    assert.notEqual(v.error, 'Item is outside the scanned folder. Scan again.',
      'root scan items are inside root');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('fresh2 M3: /run/media/<user> filesystems are listed', () => {
  const rows = core.parseDf(`Filesystem Type 1-blocks Used Available Capacity Mounted on
/dev/sda1 ext4 1000 500 500 50% /
/dev/sdb1 vfat 1000 500 500 50% /run/media/user/USB
/dev/sdc1 ext4 1000 500 500 50% /run/user/1000/doc`);
  assert.deepEqual(rows.map(r => r.mount), ['/', '/run/media/user/USB']);
});

test('fresh2 M4: unmount only removable media in per-device subdir', () => {
  const base = { path: '/dev/sdb1', type: 'part', removable: true, hotplug: true };
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '/mnt' }), false);
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '/media' }), false);
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '/run/media' }), false);
  assert.equal(core.isRemovableMedia({ ...base, removable: false, hotplug: false,
    mountpoint: '/mnt/data' }), false, 'non-removable /mnt disk never unmounted');
  assert.equal(core.isRemovableMedia({ ...base, removable: false, hotplug: false,
    mountpoint: '/media/user/USB' }), false);
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '/mnt/usb' }), true);
  assert.equal(core.isRemovableMedia({ ...base, mountpoint: '/run/media/user/USB' }), true);
  assert.match(read('app.js'), /\(d\.removable \|\| d\.hotplug\) && d\.mountpoint/);
});

test('fresh2: no dangling CSS selector swallowing alert-card rule', () => {
  const css = read('style.css');
  assert.ok(!/body:has\(#drawer\.open\)\s*\n/.test(css));
  assert.match(css, /\.alert-card\{border-color/);
});

test('fresh2: trailing-slash A.R.J icon links and version 1.1.2 aligned', () => {
  const main = read('main.js');
  for (const u of ['https://github.com/ARJ-CODEX/', 'https://arj-apps.pages.dev/',
    'https://arj-donate.pages.dev/']) assert.ok(main.includes("'" + u + "'"), u);
  assert.equal(JSON.parse(read('package.json')).version, '1.1.2');
  assert.match(read('rust/Cargo.toml'), /version = "1\.1\.2"/);
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, '1.1.2');
  assert.equal(lock.packages[''].version, '1.1.2');
});
