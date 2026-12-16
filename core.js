'use strict';
// DiskForge pure logic by A.R.J. No I/O here: parsers, validators, layout math.
const path = require('path');

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function percent(used, total) {
  if (!total || total <= 0) return 0;
  return Math.round(1000 * clamp(used / total, 0, 1)) / 10;
}

// df -P -B1 -T : Filesystem Type 1-blocks Used Available Capacity Mounted on
const PSEUDO_FS = new Set(['tmpfs', 'devtmpfs', 'proc', 'sysfs', 'cgroup', 'cgroup2',
  'devpts', 'mqueue', 'securityfs', 'debugfs', 'tracefs', 'configfs', 'fusectl',
  'pstore', 'bpf', 'hugetlbfs', 'autofs', 'binfmt_misc', 'ramfs', 'nsfs', 'efivarfs']);
function parseDf(text) {
  const rows = [];
  for (const line of String(text || '').trim().split('\n').slice(1)) {
    const p = line.trim().split(/\s+/);
    if (p.length < 7) continue;
    const [filesystem, fstype] = p;
    const total = Number(p[2]), used = Number(p[3]), avail = Number(p[4]);
    const mount = p.slice(6).join(' ');
    if (!Number.isFinite(total) || total <= 0 || !mount.startsWith('/')) continue;
    if (PSEUDO_FS.has(fstype)) continue;
    if (/^\/(snap|proc|sys|dev|run\/snapd|var\/lib\/snapd)(\/|$)/.test(mount)) continue;
    if (mount.startsWith('/run/') && mount !== '/run/media') continue;
    rows.push({ filesystem, fstype, total, used, avail, mount, percent: percent(used, total) });
  }
  // De-duplicate identical mount+filesystem (bind mounts), keep first.
  const seen = new Set();
  return rows.filter(r => {
    const k = r.mount + '\0' + r.filesystem;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : b.total - a.total));
}
// df -Pi : Filesystem Inodes IUsed IFree IUse% Mounted on
function parseDfInodes(text) {
  const map = {};
  for (const line of String(text || '').trim().split('\n').slice(1)) {
    const p = line.trim().split(/\s+/);
    if (p.length < 6) continue;
    const mount = p.slice(5).join(' ');
    const total = Number(p[1]), used = Number(p[2]), free = Number(p[3]);
    if (!mount.startsWith('/')) continue;
    map[mount] = { inodesTotal: total || 0, inodesUsed: used || 0, inodesFree: free || 0,
      inodePercent: total ? percent(used, total) : null };
  }
  return map;
}
function mergeInodes(filesystems, inodeMap) {
  return filesystems.map(f => ({ ...f, ...(inodeMap[f.mount] ||
    { inodesTotal: 0, inodesUsed: 0, inodesFree: 0, inodePercent: null }) }));
}

// lsblk -J -b ... : flatten tree, keep only well-formed rows.
const DEVICE_RE = /^\/dev\/[A-Za-z0-9._/-]+$/;
function validateDevicePath(p) {
  return typeof p === 'string' && p.length <= 128 && DEVICE_RE.test(p) &&
    !p.includes('..') && !p.endsWith('/');
}
function flattenLsblk(jsonText) {
  let data;
  try { data = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText; }
  catch { return []; }
  const out = [];
  const walk = (nodes, depth, parent) => {
    if (!Array.isArray(nodes) || depth > 6 || out.length > 512) return;
    for (const n of nodes) {
      if (!n || typeof n !== 'object') continue;
      const size = Number(n.size);
      out.push({
        name: String(n.name || '').slice(0, 64),
        path: validateDevicePath(n.path) ? n.path : '',
        size: Number.isFinite(size) && size > 0 ? size : 0,
        type: String(n.type || '').slice(0, 16),
        fstype: n.fstype ? String(n.fstype).slice(0, 32) : '',
        mountpoint: n.mountpoint ? String(n.mountpoint).slice(0, 256) : '',
        model: n.model ? String(n.model).trim().slice(0, 96) : '',
        rotational: n.rota === true,
        transport: n.tran ? String(n.tran).slice(0, 24) : '',
        label: n.label ? String(n.label).slice(0, 96) : '',
        removable: n.rm === true, hotplug: n.hotplug === true,
        depth, parent: parent || '',
      });
      if (Array.isArray(n.children)) walk(n.children, depth + 1, String(n.name || ''));
    }
  };
  walk(data && data.blockdevices, 0, '');
  return out;
}
function isRemovableMedia(dev) {
  if (!dev || !validateDevicePath(dev.path)) return false;
  if (!['part', 'disk'].includes(dev.type)) return false;
  if (dev.mountpoint === '/' || dev.mountpoint === '/home' || dev.mountpoint === '/boot' ||
      dev.mountpoint === '/boot/efi') return false;
  return dev.removable || dev.hotplug ||
    /^\/(media|run\/media|mnt)(\/|$)/.test(dev.mountpoint || '');
}

// smartctl -j -H -A : extract only fields that are actually present.
function parseSmart(jsonText) {
  let d;
  try { d = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText; }
  catch { return null; }
  if (!d || typeof d !== 'object') return null;
  const messages = Array.isArray(d.smartctl && d.smartctl.messages)
    ? d.smartctl.messages.map(m => String((m && m.string) || '')).filter(Boolean).slice(0, 4) : [];
  const health = d.smart_status && typeof d.smart_status.passed === 'boolean'
    ? (d.smart_status.passed ? 'Passed' : 'Failed') : null;
  const temp = d.temperature && Number.isFinite(d.temperature.current) ? d.temperature.current : null;
  const hours = d.power_on_time && Number.isFinite(d.power_on_time.hours) ? d.power_on_time.hours : null;
  const cycles = Number.isFinite(d.power_cycle_count) ? d.power_cycle_count : null;
  let reallocated = null, pending = null;
  const table = d.ata_smart_attributes && d.ata_smart_attributes.table;
  if (Array.isArray(table)) {
    for (const a of table) {
      const raw = a && a.raw && Number(a.raw.value);
      if (!Number.isFinite(raw)) continue;
      if (a.id === 5) reallocated = raw;
      if (a.id === 197) pending = raw;
    }
  }
  let nvmeUsed = null, nvmeSpare = null;
  const nvme = d.nvme_smart_health_information_log;
  if (nvme && typeof nvme === 'object') {
    if (Number.isFinite(nvme.percentage_used)) nvmeUsed = nvme.percentage_used;
    if (Number.isFinite(nvme.available_spare)) nvmeSpare = nvme.available_spare;
  }
  const model = d.model_name ? String(d.model_name).slice(0, 96) : '';
  if (!health && temp == null && hours == null && reallocated == null && nvmeUsed == null) {
    return { available: false, model, messages };
  }
  return { available: true, model, health, tempC: temp, powerOnHours: hours,
    powerCycles: cycles, reallocated, pending, nvmeUsedPercent: nvmeUsed,
    nvmeSparePercent: nvmeSpare, messages };
}

const TYPE_CATEGORIES = [
  ['Images', ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'tiff', 'heic', 'ico']],
  ['Video', ['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'wmv']],
  ['Audio', ['mp3', 'flac', 'ogg', 'wav', 'm4a', 'aac', 'opus']],
  ['Documents', ['pdf', 'doc', 'docx', 'odt', 'txt', 'md', 'rtf', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp', 'csv', 'epub']],
  ['Archives', ['zip', 'tar', 'gz', 'bz2', 'xz', 'zst', '7z', 'rar', 'iso', 'img', 'deb', 'rpm', 'appimage']],
  ['Code', ['js', 'ts', 'py', 'rs', 'c', 'h', 'cpp', 'hpp', 'java', 'go', 'html', 'css', 'json', 'toml', 'yaml', 'yml', 'sh', 'lock']],
  ['Databases', ['db', 'sqlite', 'sqlite3', 'mdb']],
];
const EXT_TO_CATEGORY = {};
for (const [cat, exts] of TYPE_CATEGORIES) for (const e of exts) EXT_TO_CATEGORY[e] = cat;
function categoryForName(name) {
  const base = String(name || '');
  const i = base.lastIndexOf('.');
  if (i <= 0 || i === base.length - 1) return 'Other';
  return EXT_TO_CATEGORY[base.slice(i + 1).toLowerCase()] || 'Other';
}
function extensionOf(name) {
  const base = String(name || '');
  const i = base.lastIndexOf('.');
  if (i <= 0 || i === base.length - 1) return '(none)';
  return base.slice(i + 1).toLowerCase().slice(0, 16);
}

// Cleanup allowlist: children of ~/.cache and of the trash dirs only.
// The roots themselves, home, and anything outside are never deletable here.
function cleanRoots(home) {
  return [
    path.join(home, '.cache'),
    path.join(home, '.local', 'share', 'Trash', 'files'),
    path.join(home, '.local', 'share', 'Trash', 'info'),
  ];
}
function isSafeCleanTarget(home, target) {
  if (typeof home !== 'string' || typeof target !== 'string' || !path.isAbsolute(target)) return false;
  if (target.includes('\0')) return false;
  const resolved = path.resolve(target);
  const homeResolved = path.resolve(home);
  if (resolved === homeResolved || resolved === '/') return false;
  return cleanRoots(homeResolved).some(root => {
    const r = path.resolve(root);
    return resolved.startsWith(r + path.sep);
  });
}
// Scan roots: any absolute directory except pseudo-filesystems.
function isSafeScanRoot(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || target.includes('\0')) return false;
  const r = path.resolve(target);
  return !/^\/(proc|sys|dev)(\/|$)/.test(r);
}

// Squarified-ish treemap: simple slice-and-dice with aspect-aware direction.
// Input items [{label, bytes}], output rects in a width x height box (0..1 fractions
// when width=height=1). Deterministic, total area proportional to bytes.
function treemapLayout(items, width = 1, height = 1) {
  const clean = (items || []).filter(i => i && i.bytes > 0)
    .map(i => ({ label: String(i.label || ''), bytes: i.bytes, path: i.path || '' }))
    .sort((a, b) => b.bytes - a.bytes);
  const total = clean.reduce((a, i) => a + i.bytes, 0);
  if (!total) return [];
  const rects = [];
  const layout = (list, x, y, w, h, sum) => {
    if (!list.length || w <= 0 || h <= 0) return;
    if (list.length === 1) {
      rects.push({ ...list[0], x, y, w, h, share: list[0].bytes / total });
      return;
    }
    // Split near half of remaining bytes for balanced rectangles.
    let acc = 0, idx = 0;
    while (idx < list.length - 1 && acc + list[idx].bytes < sum / 2) { acc += list[idx].bytes; idx++; }
    if (idx === 0) { acc = list[0].bytes; idx = 1; }
    const a = list.slice(0, idx), b = list.slice(idx);
    const frac = acc / sum;
    if (w >= h) {
      layout(a, x, y, w * frac, h, acc);
      layout(b, x + w * frac, y, w * (1 - frac), h, sum - acc);
    } else {
      layout(a, x, y, w, h * frac, acc);
      layout(b, x, y + h * frac, w, h * (1 - frac), sum - acc);
    }
  };
  layout(clean, 0, 0, width, height, total);
  return rects;
}

// Duplicate groups: input hashed files [{path,size,hash}], output groups with
// reclaimable bytes (keeping one copy), sorted by reclaimable desc.
function duplicateGroups(files, minSize = 1) {
  const byKey = new Map();
  for (const f of files || []) {
    if (!f || !f.hash || !(f.size >= minSize)) continue;
    const key = f.size + ':' + f.hash;
    if (!byKey.has(key)) byKey.set(key, { size: f.size, hash: f.hash, paths: [] });
    byKey.get(key).paths.push(String(f.path));
  }
  return [...byKey.values()]
    .filter(g => g.paths.length > 1)
    .map(g => ({ ...g, paths: [...new Set(g.paths)].sort(),
      count: new Set(g.paths).size, reclaimable: g.size * (new Set(g.paths).size - 1) }))
    .filter(g => g.count > 1)
    .sort((a, b) => b.reclaimable - a.reclaimable);
}

function benchmarkStats(bytes, writeMs, readMs) {
  const mb = bytes / (1024 * 1024);
  const rate = ms => ms > 0 ? Math.round(10 * mb / (ms / 1000)) / 10 : 0;
  return { bytes, writeMBs: rate(writeMs), readMBs: rate(readMs),
    writeMs: Math.round(writeMs), readMs: Math.round(readMs) };
}
function usageBand(pct) {
  if (pct >= 95) return 'Critical';
  if (pct >= 85) return 'High';
  if (pct >= 70) return 'Moderate';
  return 'Healthy';
}
function sortBySizeDesc(rows) { return [...rows].sort((a, b) => (b.bytes || 0) - (a.bytes || 0)); }

module.exports = { formatBytes, clamp, percent, parseDf, parseDfInodes, mergeInodes,
  validateDevicePath, flattenLsblk, isRemovableMedia, parseSmart,
  categoryForName, extensionOf, cleanRoots, isSafeCleanTarget, isSafeScanRoot,
  treemapLayout, duplicateGroups, benchmarkStats, usageBand, sortBySizeDesc };
