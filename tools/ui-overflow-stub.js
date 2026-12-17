'use strict';
/* DiskForge overflow-audit stub by A.R.J (2026-12-17). Hostile seeded data:
   long unbroken mount/device/label strings, long paths, huge byte/count
   numbers, so tools/ui-overflow.js can prove nothing overflows its frame. */
const { contextBridge } = require('electron');
const LONG = 'VeryLongUnbrokenLabelThatMustNeverOverflowItsFrame1234567890';
const PATH = '/home/user/' + 'a-very-long-directory-name/'.repeat(6) +
  'file-name-that-is-also-very-long.txt';
const HUGE = 9876543210987654; /* ~8.8 PB after formatting */
const fsRow = (mount, pct) => ({
  mount, filesystem: '/dev/mapper/' + LONG, fstype: 'ext4-' + LONG,
  total: HUGE, used: HUGE - 123456789, avail: 123456789, percent: pct,
  inodePercent: 100, inodesUsed: 123456789012, inodesTotal: 123456789012,
});
const fileRow = bytes => ({ path: PATH, bytes, mtimeMs: Date.now() - 86400000 * 400 });
contextBridge.exposeInMainWorld('diskForge', {
  reportExitState: () => {},
  overview: async () => ({
    home: PATH, scanner: 'rust-' + LONG, mountToolAvailable: true,
    root: fsRow('/media/user/' + LONG, 100),
    homeFs: fsRow('/home', 99),
    filesystems: [fsRow('/media/user/' + LONG, 100), fsRow('/', 87), fsRow('/boot/efi', 42)],
    deviceCount: 123456, partitionCount: 789012,
    trashBytes: HUGE, trashCount: 123456789,
  }),
  filesystems: async () => [fsRow('/media/user/' + LONG, 100), fsRow('/', 87)],
  devices: async () => ({ mountToolAvailable: true, error: LONG, devices: [
    { name: LONG, path: '/dev/disk/by-id/' + LONG, model: LONG + ' Solid State Drive',
      label: LONG, size: HUGE, type: 'disk', fstype: 'ext4', mountpoint: '/media/user/' + LONG,
      rotational: false, transport: 'nvme-' + LONG, removable: true, hotplug: true, depth: 0 },
    { name: 'sdb1', path: '/dev/sdb1', model: '', label: 'USB', size: 64000000000,
      type: 'part', fstype: 'vfat', mountpoint: '', rotational: false,
      transport: 'usb', removable: true, hotplug: true, depth: 1 },
  ] }),
  smart: async () => ({ available: true, drives: [
    { path: '/dev/disk/by-id/' + LONG, model: LONG, available: true, health: 'Passed',
      tempC: 123, powerOnHours: 123456789, powerCycles: 98765432,
      reallocated: 1234567, pending: 7654321, nvmeUsedPercent: 100, nvmeSparePercent: 100 },
    { path: '/dev/sdb', model: LONG, available: false, note: LONG + ' ' + PATH },
  ] }),
  analyze: async () => ({
    root: PATH, totalBytes: HUGE, fileCount: 123456789, dirCount: 98765432,
    engine: 'rust-' + LONG, errors: 123456, symlinks: 654321, truncated: true,
    topLevel: [
      { label: LONG, path: PATH, bytes: HUGE / 2 },
      { label: 'Documents', path: '/home/user/Documents', bytes: HUGE / 4 },
      { label: LONG + '2', path: PATH, bytes: HUGE / 8 },
    ],
    largestFolders: [{ path: PATH, bytes: HUGE / 2 }],
    largestFiles: [fileRow(HUGE / 3)], oldLargeFiles: [fileRow(HUGE / 5)],
    byCategory: [{ label: LONG, files: 12345678, bytes: HUGE / 2 }],
    byExtension: [{ label: '.' + LONG, files: 123456, bytes: HUGE / 4 }],
  }),
  dupes: async () => ({
    root: PATH, reclaimable: HUGE, engine: 'rust-' + LONG,
    scanned: 123456789, hashed: 98765432, hashedBytes: HUGE,
    errors: 12345, truncated: true,
    groups: [{ count: 123456, size: HUGE / 10, reclaimable: HUGE / 2,
      hash: 'a'.repeat(64), paths: [PATH, PATH + '.copy'] }],
  }),
  cancel: async () => ({ ok: true }),
  cleanupScan: async () => ({
    trashBytes: HUGE, trashCount: 123456,
    categories: [
      { id: 'cache', title: LONG, description: LONG + ' ' + PATH, bytes: HUGE,
        items: [{ path: PATH, label: LONG, bytes: HUGE / 2, files: 123456789 }] },
      { id: 'trash', title: 'Trash', description: 'Items in the trash.',
        bytes: HUGE / 4,
        items: [{ path: PATH, label: 'Trash contents', bytes: HUGE / 4, files: 12345 }] },
    ],
  }),
  cleanupPlan: async items => ({ planId: 'stub-plan', count: items.length,
    bytes: HUGE, items: items.map(i => ({ label: i.label, path: i.path, bytes: HUGE / 2 })) }),
  cleanupExecute: async () => ({ freed: HUGE, results: [{ ok: true }] }),
  mountAction: async () => ({ ok: true, message: 'Mounted ' + PATH }),
  benchmark: async () => ({ bytes: 536870912, writeMBs: 123456.7,
    readMBs: 987654.3, note: LONG + ' ' + PATH }),
  reveal: async () => ({ ok: true }),
  trashDuplicate: async () => ({ ok: true }),
  openHome: async () => ({ ok: true }),
  onProgress: () => () => {},
});
