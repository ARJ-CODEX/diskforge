import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('fresh3: read-only ISO/UDF/ro mounts raise no low-space alert', () => {
  const rows = [
    { mount: '/media/iso', filesystem: '/dev/sr0', fstype: 'iso9660', total: 100, used: 100, avail: 0, inodePercent: 100 },
    { mount: '/media/udf', filesystem: '/dev/sr1', fstype: 'udf', total: 100, used: 100, avail: 0 },
    { mount: '/snap/x', filesystem: '/dev/loop0', fstype: 'squashfs', total: 100, used: 100, avail: 0 },
    { mount: '/ro-data', filesystem: '/dev/sdb1', fstype: 'ext4', total: 100, used: 100, avail: 0, readOnly: true },
    { mount: '/', filesystem: '/dev/sda1', fstype: 'ext4', total: 100, used: 99, avail: 1 },
  ];
  const alerts = core.evaluateAlerts(rows, { minFreeBytes: 10 });
  assert.deepEqual(alerts.map(a => a.mount), ['/']);
  assert.equal(alerts[0].level, 'critical');
});

test('fresh3: read-only mounts get no usage history/trend', () => {
  const r = core.appendUsageSnapshot({}, [
    { mount: '/media/iso', filesystem: '/dev/sr0', fstype: 'iso9660', total: 100, used: 100, avail: 0 },
    { mount: '/', filesystem: '/dev/sda1', fstype: 'ext4', total: 100, used: 50, avail: 50 },
  ], Date.now());
  assert.deepEqual(Object.keys(r.history), ['/']);
});

test('fresh3: mountinfo parsing decodes escapes and ro option', () => {
  const info = core.parseMountInfo([
    '36 25 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
    '37 36 11:0 / /media/My\\040ISO ro,nosuid,nodev - iso9660 /dev/sr0 ro',
    '38 36 8:17 / /mnt/data ro,relatime - ext4 /dev/sdb1 ro',
    'garbage line',
  ].join('\n'));
  assert.equal(info['/'].readOnly, false);
  assert.equal(info['/media/My ISO'].readOnly, true);
  assert.equal(info['/media/My ISO'].fstype, 'iso9660');
  assert.equal(info['/mnt/data'].readOnly, true);
  const annotated = core.annotateReadOnly(
    [{ mount: '/mnt/data', fstype: 'ext4' }, { mount: '/', fstype: 'ext4' }], info);
  assert.equal(annotated[0].readOnly, true);
  assert.equal(annotated[1].readOnly, false);
});

test('fresh3: hung mount cannot sink listing (per-mount probe wiring)', () => {
  const main = read('main.js');
  assert.match(main, /parseMountInfo/);
  assert.match(main, /run\('df', \['-P', '-B1', '-T', '--', m\.mount\], 3000\)/);
  assert.doesNotMatch(main, /run\('df', \['-P', '-B1', '-T'\], 15000\)/);
});

test('fresh3: version aligned everywhere incl. Cargo.lock, bin present', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '1.1.2');
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, '1.1.2');
  assert.equal(lock.packages[''].version, '1.1.2');
  assert.match(read('rust/Cargo.toml'), /version = "1\.1\.2"/);
  assert.match(read('rust/Cargo.lock'), /name = "diskforge-scan"\nversion = "1\.1\.2"/);
  assert.match(read('GUIDE.md'), /Version 1\.1\.2/);
  assert.match(read('RELEASE_NOTES.md'), /# DiskForge 1\.1\.2/);
  const bin = path.join(root, 'bin/diskforge-scan');
  assert.ok(fs.existsSync(bin) && fs.statSync(bin).size > 100000, 'bundled Rust helper exists');
  fs.accessSync(bin, fs.constants.X_OK);
});
