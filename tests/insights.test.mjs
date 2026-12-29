/* Insights tests: history/trend/projection, alerts, report export,
   finders with preview-trash verification. Current-standards mapping:
   ISO/IEC/IEEE 29119 test design, ISTQB boundary/equivalence/decision
   tables, OWASP CSV-injection checks, property-style invariants. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const scan = require('../scan.js');
const DAY = 86400000;
const root = path.join(import.meta.dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('alert settings: defaults, clamping, warn<critical invariant', () => {
  assert.deepEqual(core.sanitizeAlertSettings(), core.DEFAULT_ALERT_SETTINGS);
  assert.deepEqual(core.sanitizeAlertSettings(null), core.DEFAULT_ALERT_SETTINGS);
  assert.equal(core.sanitizeAlertSettings({ warnPercent: 1 }).warnPercent, 50);
  assert.equal(core.sanitizeAlertSettings({ warnPercent: 999 }).warnPercent, 99);
  const s = core.sanitizeAlertSettings({ warnPercent: 95, criticalPercent: 90 });
  assert.ok(s.warnPercent < s.criticalPercent, JSON.stringify(s));
  const s2 = core.sanitizeAlertSettings({ warnPercent: 99, criticalPercent: 99 });
  assert.ok(s2.warnPercent < s2.criticalPercent);
  assert.equal(core.sanitizeAlertSettings({ minFreeBytes: -5 }).minFreeBytes, 0);
  assert.equal(core.sanitizeAlertSettings({ minFreeBytes: 'x' }).minFreeBytes, 0);
  assert.equal(core.sanitizeAlertSettings({ enabled: false }).enabled, false);
});

test('alerts decision table: percent, free bytes, inodes, disabled', () => {
  const fsx = (mount, used, total, avail, inodePercent = null) =>
    ({ mount, filesystem: '/dev/x', fstype: 'ext4', used, total, avail, inodePercent });
  assert.equal(core.evaluateAlerts([fsx('/', 50, 100, 50)]).length, 0);
  assert.equal(core.evaluateAlerts([fsx('/', 85, 100, 15)])[0].level, 'warning');
  assert.equal(core.evaluateAlerts([fsx('/', 95, 100, 5)])[0].level, 'critical');
  assert.equal(core.evaluateAlerts([fsx('/', 10, 100, 90)], { enabled: false, warnPercent: 5 }).length, 0);
  const free = core.evaluateAlerts([fsx('/', 10, 100, 3)], { minFreeBytes: 10 });
  assert.equal(free[0].level, 'warning'); assert.match(free[0].reason, /free/);
  assert.equal(core.evaluateAlerts([fsx('/', 10, 100, 0)], { minFreeBytes: 10 })[0].level, 'critical');
  assert.equal(core.evaluateAlerts([fsx('/', 10, 100, 90, 96)])[0].level, 'critical');
  assert.equal(core.evaluateAlerts([fsx('/', 10, 100, 90, 86)])[0].level, 'warning');
  const sorted = core.evaluateAlerts([fsx('/a', 86, 100, 14), fsx('/b', 99, 100, 1)]);
  assert.equal(sorted[0].mount, '/b', 'critical first');
  assert.equal(core.evaluateAlerts([null, {}, fsx('/x', 1, 0, 0)]).length, 0);
});

test('alert transitions: notify only on crossing/escalation, re-arm on recovery', () => {
  const a = level => [{ mount: '/', level, percent: 90, avail: 1, total: 10, reason: 'r' }];
  let t = core.alertTransitions({}, a('warning'));
  assert.equal(t.notify.length, 1);
  t = core.alertTransitions(t.levels, a('warning'));
  assert.equal(t.notify.length, 0, 'same level must not re-notify');
  t = core.alertTransitions(t.levels, a('critical'));
  assert.equal(t.notify.length, 1, 'escalation notifies');
  t = core.alertTransitions(t.levels, []);
  assert.deepEqual(t.levels, {}, 'recovery clears level');
  t = core.alertTransitions(t.levels, a('warning'));
  assert.equal(t.notify.length, 1, 're-armed after recovery');
});

test('history: snapshot throttle-refresh, retention, sanitization of hostile data', () => {
  const now = 100 * DAY;
  const f = used => [{ mount: '/', filesystem: '/dev/sda', fstype: 'ext4', total: 1000, used, avail: 1000 - used, inodePercent: 10 }];
  let r = core.appendUsageSnapshot({}, f(100), now);
  assert.equal(r.history['/'].points.length, 1);
  r = core.appendUsageSnapshot(r.history, f(110), now + 3600000);
  assert.equal(r.history['/'].points.length, 1, 'within 6h refreshes, not appends');
  assert.equal(r.history['/'].points[0].used, 110);
  r = core.appendUsageSnapshot(r.history, f(120), now + 7 * 3600000);
  assert.equal(r.history['/'].points.length, 2);
  const old = { '/': { points: [{ t: now - 401 * DAY, total: 1000, used: 1, avail: 999 }] } };
  r = core.appendUsageSnapshot(old, f(200), now);
  assert.equal(r.history['/'].points.length, 1, 'older than retention pruned');
  const hostile = core.sanitizeHistory({
    'relative': { points: [{ t: now, total: 1, used: 1, avail: 0 }] },
    '/': { points: [
      { t: now + 10 * DAY, total: 100, used: 1, avail: 99 },
      { t: now, total: -1, used: 1, avail: 0 },
      { t: now, total: 100, used: 500, avail: 0 },
      { t: 'x', total: 100, used: 1, avail: 0 }, null] },
    '/x': 'nope',
  }, now);
  assert.deepEqual(Object.keys(hostile), ['/']);
  assert.equal(hostile['/'].points.length, 1);
  assert.equal(hostile['/'].points[0].used, 100, 'used clamped to total');
  assert.deepEqual(core.sanitizeHistory('junk'), {});
  assert.deepEqual(core.sanitizeHistory([1, 2]), {});
});

test('projection: linear growth, flat, shrinking, insufficient, confidence', () => {
  const now = 200 * DAY;
  const pts = (n, stepDays, startUsed, perStep, avail) => Array.from({ length: n }, (_, i) => ({
    t: now - (n - 1 - i) * stepDays * DAY, total: 100000,
    used: startUsed + i * perStep, avail: avail - i * perStep, percent: 50 }));
  let p = core.trendProjection(pts(15, 1, 1000, 100, 5000), now);
  assert.equal(p.slopeBytesPerDay, 100);
  assert.equal(p.delta7Days, 700);
  assert.equal(p.projectedUsed30Days, 2400 + 3000);
  assert.ok(p.daysToFull > 0 && p.fullDate > now);
  assert.equal(p.confidence, 'good');
  assert.equal(p.r2, 1);
  p = core.trendProjection(pts(10, 1, 1000, 0, 5000), now);
  assert.equal(p.slopeBytesPerDay, 0); assert.equal(p.daysToFull, null);
  p = core.trendProjection(pts(10, 1, 5000, -100, 5000), now);
  assert.ok(p.slopeBytesPerDay < 0); assert.equal(p.daysToFull, null);
  assert.match(p.reason, /shrinking/);
  p = core.trendProjection(pts(1, 1, 1000, 100, 5000), now);
  assert.equal(p.confidence, 'insufficient'); assert.equal(p.slopeBytesPerDay, null);
  p = core.trendProjection([
    { t: now - 3600000, used: 100, avail: 900 }, { t: now, used: 200, avail: 800 }], now);
  assert.equal(p.confidence, 'insufficient', 'sub-day span cannot project');
  assert.equal(core.trendProjection([], now).points, 0);
  assert.equal(core.trendProjection(null, now).confidence, 'insufficient');
});

test('report: CSV escaping, formula injection, JSON shape, finder section', () => {
  const now = 200 * DAY;
  const report = core.buildReport({ generatedAt: now, version: '1.1.3',
    filesystems: [{ mount: '/media/data', filesystem: '=cmd,"x"', fstype: 'ext4',
      total: 1000, used: 960, avail: 40, inodePercent: 5 }],
    history: { '/media/data': { filesystem: '/dev/x', fstype: 'ext4', points: [
      { t: now - 10 * DAY, total: 1000, used: 800, avail: 200 },
      { t: now, total: 1000, used: 960, avail: 40 }] } },
    finders: { root: '/home/u', minAgeDays: 90, emptyDirCount: 2, brokenLinkCount: 1,
      oldFileCount: 3, oldFileBytes: 123, truncated: false, errors: 0 } });
  const csv = core.reportToCsv(report);
  assert.ok(csv.includes('"\'=cmd,""x"""'),
    'formula-leading cell neutralized and quotes doubled');
  assert.match(csv, /critical/);
  assert.match(csv, /Empty folders,2/);
  assert.ok(csv.endsWith('\r\n'));
  const json = JSON.parse(JSON.stringify(report));
  assert.equal(json.app, 'DiskForge');
  assert.equal(json.alerts[0].level, 'critical');
  assert.equal(json.trends[0].slopeBytesPerDay, 16);
  assert.ok(json.trends[0].fullDate);
  assert.equal(core.csvCell('=1+1'), "'=1+1");
  assert.equal(core.csvCell('@x'), "'@x");
  assert.equal(core.csvCell('a,b'), '"a,b"');
  assert.equal(core.csvCell(null), '');
});

test('finder selection dedupe: ancestor covers descendant, spelling variants', () => {
  const out = core.dedupeFinderSelection([
    { path: '/a/b/c', kind: 'empty-dir' }, { path: '/a/b/', kind: 'empty-dir' },
    { path: '/a/./b', kind: 'empty-dir' }, { path: '/a/other', kind: 'old-file' },
    { path: '/a/bc', kind: 'old-file' }, { path: 'x\0y' }, null]);
  assert.deepEqual(out.map(i => i.path), ['/a/b', '/a/bc', '/a/other']);
});

function finderFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diskforge-finders-'));
  fs.mkdirSync(path.join(dir, 'empty-nested/inner'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'has-file'));
  fs.writeFileSync(path.join(dir, 'has-file/keep.txt'), 'keep');
  fs.mkdirSync(path.join(dir, 'has-link'));
  fs.symlinkSync(path.join(dir, 'has-file/keep.txt'), path.join(dir, 'has-link/good-link'));
  fs.symlinkSync(path.join(dir, 'missing.bin'), path.join(dir, 'broken-link'));
  fs.symlinkSync(path.join(dir, 'loop-b'), path.join(dir, 'loop-a'));
  fs.symlinkSync(path.join(dir, 'loop-a'), path.join(dir, 'loop-b'));
  const oldBig = path.join(dir, 'old-big.bin');
  fs.writeFileSync(oldBig, Buffer.alloc(100000, 1));
  const oldDate = new Date(Date.now() - 400 * DAY);
  fs.utimesSync(oldBig, oldDate, oldDate);
  const oldSmall = path.join(dir, 'old-small.bin');
  fs.writeFileSync(oldSmall, Buffer.alloc(1000, 2));
  fs.utimesSync(oldSmall, oldDate, oldDate);
  fs.writeFileSync(path.join(dir, 'new-big.bin'), Buffer.alloc(200000, 3));
  return dir;
}

test('finders: empty nested, broken+loop links, largest-by-age ranking', async () => {
  const dir = finderFixture();
  try {
    const r = await scan.finders(dir, { minAgeDays: 90 });
    assert.equal(r.cancelled, false);
    const empties = r.emptyDirs.map(i => path.relative(dir, i.path)).sort();
    assert.deepEqual(empties, ['empty-nested', 'empty-nested/inner']);
    assert.equal(r.emptyDirs.find(i => i.path.endsWith('empty-nested')).nestedEmpty, true);
    assert.equal(r.brokenLinkCount, 3, 'missing target + two loop links');
    assert.ok(r.brokenLinks.some(i => i.reason === 'link loop'));
    assert.ok(!r.brokenLinks.some(i => i.path.includes('good-link')));
    assert.equal(r.oldFileCount, 2, 'new big file excluded by age');
    assert.ok(r.oldFiles[0].path.endsWith('old-big.bin'), 'size x age ranks big first');
    assert.ok(r.oldFiles[0].ageDays >= 399);
    const anyAge = await scan.finders(dir, { minAgeDays: 0 });
    assert.ok(anyAge.oldFileCount >= 4);
    const cancelled = await scan.finders(dir, { token: { cancelled: true } });
    assert.equal(cancelled.cancelled, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('finder verification: changed items refused, unchanged accepted', async () => {
  const dir = finderFixture();
  try {
    const r = await scan.finders(dir, { minAgeDays: 90 });
    const empty = r.emptyDirs.find(i => i.path.endsWith('inner'));
    assert.equal((await scan.verifyFinderItem(empty, dir)).ok, true);
    fs.writeFileSync(path.join(empty.path, 'surprise.txt'), 'x');
    assert.equal((await scan.verifyFinderItem(empty, dir)).ok, false,
      'no longer empty must be refused');
    const broken = r.brokenLinks.find(i => i.path.endsWith('broken-link'));
    assert.equal((await scan.verifyFinderItem(broken, dir)).ok, true);
    fs.writeFileSync(path.join(dir, 'missing.bin'), 'now exists');
    assert.equal((await scan.verifyFinderItem(broken, dir)).ok, false,
      'target now exists must be refused');
    const old = r.oldFiles[0];
    assert.equal((await scan.verifyFinderItem(old, dir)).ok, true);
    fs.appendFileSync(old.path, 'more');
    assert.equal((await scan.verifyFinderItem(old, dir)).ok, false,
      'size changed must be refused');
    assert.equal((await scan.verifyFinderItem(
      { kind: 'old-file', path: '/etc/passwd', bytes: 1, mtimeMs: 1 }, dir)).ok, false,
      'outside scanned root refused');
    assert.equal((await scan.verifyFinderItem(
      { kind: 'empty-dir', path: dir }, dir)).ok, false, 'root itself refused');
    assert.equal((await scan.verifyFinderItem(null, dir)).ok, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('finders: entry cap truncates honestly and never claims unscanned empty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diskforge-cap-'));
  try {
    for (let i = 0; i < 50; i++) {
      fs.mkdirSync(path.join(dir, 'd' + i));
      fs.writeFileSync(path.join(dir, 'd' + i, 'f.txt'), 'x');
    }
    const r = await scan.finders(dir, { minAgeDays: 0, maxEntries: 10 });
    assert.equal(r.truncated, true);
    assert.equal(r.emptyDirCount, 0, 'unscanned folders are not claimed empty');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('wiring: IPC allowlist, preload, view, print CSS, version, no credit phrase', () => {
  const main = read('main.js'), app = read('app.js'), preload = read('preload.js');
  for (const ch of ['df:insights', 'df:alert-settings', 'df:export-report',
    'df:print-report', 'df:finders', 'df:trash-finders'])
    assert.ok(main.includes(`handle('${ch}'`), ch + ' handler');
  assert.match(main, /Notification\.isSupported/);
  assert.match(main, /alertTransitions/);
  assert.match(main, /verifyFinderItem/);
  assert.match(main, /showSaveDialog/);
  assert.match(preload, /trashFinders/);
  assert.match(app, /'insights', 'Insights'/);
  assert.match(app, /exportCsvBtn/);
  assert.match(read('style.css'), /@media print/);
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '1.1.3');
  for (const f of ['app.js', 'main.js', 'core.js', 'scan.js', 'index.html',
    'README.md', 'GUIDE.md', 'guide.js', 'CHANGELOG.md', 'RELEASE_NOTES.md', 'package.json'])
    assert.doesNotMatch(read(f), /by A\.R\.J/i, f + ' must not carry the credit phrase');
  assert.match(read('index.html'), /© A\.R\.J/);
  assert.match(read('GUIDE.md'), /Version 1.1.3/);
  assert.match(read('guide.js'), /Finders/);
});

test('self-hunt regressions: mount reuse resets trend, fill date anchors to last snapshot', () => {
  const now = 300 * DAY;
  let r = core.appendUsageSnapshot({}, [{ mount: '/media/usb', filesystem: '/dev/sdb1',
    fstype: 'vfat', total: 1000, used: 900, avail: 100 }], now - 10 * DAY);
  r = core.appendUsageSnapshot(r.history, [{ mount: '/media/usb', filesystem: '/dev/sdc1',
    fstype: 'ext4', total: 2000, used: 100, avail: 1900 }], now);
  assert.equal(r.history['/media/usb'].points.length, 1,
    'different filesystem at same mount must not inherit trend');
  assert.equal(r.history['/media/usb'].points[0].used, 100);
  const p = core.trendProjection([
    { t: now - 20 * DAY, used: 0, avail: 1000 },
    { t: now - 10 * DAY, used: 500, avail: 500 }], now);
  assert.equal(p.daysToFull, 10);
  assert.equal(p.fullDate, now, 'fill date counts from last snapshot, not from now');
});
