'use strict';
// DiskForge pure logic. No I/O here: parsers, validators, layout math.
const path = require('path');
const { StringDecoder } = require('string_decoder');

// Decode a byte stream chunk by chunk without corrupting multi-byte UTF-8
// characters split across chunk boundaries. Decoding each chunk on its own
// (String(chunk)) turns a split character into U+FFFD replacement chars,
// which silently corrupts mount points, labels, model names, and file
// paths in tool output. push() returns only complete characters; end()
// flushes any trailing partial sequence as U+FFFD instead of throwing.
function createUtf8Decoder() {
  const dec = new StringDecoder('utf8');
  return { push: chunk => dec.write(chunk), end: () => dec.end() };
}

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
// Filesystems that can never gain free space: a mounted ISO/UDF/squashfs
// image is always 100% used with 0 available, so low-space alerts and
// usage-history trends for it are permanent false alarms.
const READONLY_FS = new Set(['iso9660', 'udf', 'squashfs', 'erofs', 'cramfs', 'romfs']);
function isReadOnlyFs(f) {
  return !!f && (f.readOnly === true || READONLY_FS.has(String(f.fstype || '').toLowerCase()));
}
function isListableMount(mount, fstype) {
  if (!mount || !mount.startsWith('/')) return false;
  if (PSEUDO_FS.has(fstype)) return false;
  if (/^\/(snap|proc|sys|dev|run\/snapd|var\/lib\/snapd)(\/|$)/.test(mount)) return false;
  if (mount.startsWith('/run/') && mount !== '/run/media' && !mount.startsWith('/run/media/')) return false;
  return true;
}
// /proc/self/mountinfo: id parent major:minor root mountpoint options
// [optional fields] - fstype source super-options. Mount points escape
// space/tab/newline/backslash as octal (\040 etc.).
function parseMountInfo(text) {
  const map = {};
  for (const line of String(text || '').split('\n')) {
    const sep = line.indexOf(' - ');
    if (sep < 0) continue;
    const head = line.slice(0, sep).split(' ');
    const tail = line.slice(sep + 3).split(' ');
    if (head.length < 6 || tail.length < 2) continue;
    const mount = head[4].replace(/\\(040|011|012|134)/g,
      (m, o) => String.fromCharCode(parseInt(o, 8)));
    if (!mount.startsWith('/')) continue;
    const fstype = tail[0];
    const options = head[5].split(',');
    // Later mounts shadow earlier ones at the same point: keep the last.
    map[mount] = { mount, fstype, filesystem: tail[1] || '',
      readOnly: options.includes('ro') || READONLY_FS.has(fstype.toLowerCase()) };
  }
  return map;
}
function annotateReadOnly(filesystems, mountInfo) {
  return (filesystems || []).map(f => {
    const info = mountInfo && mountInfo[f.mount];
    return { ...f, readOnly: isReadOnlyFs(f) || !!(info && info.readOnly) };
  });
}
function parseDf(text) {
  const rows = [];
  for (const line of String(text || '').trim().split('\n').slice(1)) {
    const p = line.trim().split(/\s+/);
    if (p.length < 7) continue;
    const [filesystem, fstype] = p;
    const total = Number(p[2]), used = Number(p[3]), avail = Number(p[4]);
    const mount = p.slice(6).join(' ');
    if (!Number.isFinite(total) || total <= 0 || !mount.startsWith('/')) continue;
    if (!Number.isFinite(used) || used < 0 || !Number.isFinite(avail) || avail < 0) continue;
    if (!isListableMount(mount, fstype)) continue;
    rows.push({ filesystem, fstype, total, used, avail, mount, percent: percent(used, total),
      readOnly: READONLY_FS.has(fstype.toLowerCase()) });
  }
  // De-duplicate identical mount+filesystem (bind mounts), keep first.
  const seen = new Set();
  return rows.filter(r => {
    const k = r.mount + '\0' + r.filesystem;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : b.total - a.total))
    .slice(0, 512);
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
    if (![total, used, free].every(v => Number.isFinite(v) && v >= 0)) continue;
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
  if (typeof p !== 'string' || p.length > 128 || !DEVICE_RE.test(p)) return false;
  if (p.endsWith('/')) return false;
  // Reject empty, '.' and '..' segments: /dev//sda and /dev/./sda are not
  // device names lsblk reports, and must not alias a real device path.
  return p.split('/').slice(2).every(seg => seg && seg !== '.' && seg !== '..');
}
function flattenLsblk(jsonText) {
  let data;
  try { data = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText; }
  catch { return []; }
  const out = [];
  const walk = (nodes, depth, parent) => {
    if (!Array.isArray(nodes) || depth > 6 || out.length > 512) return;
    for (const n of nodes) {
      if (out.length >= 512) return; // cap inside loop: one huge array must not bypass it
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
  // A mounted device is eligible only under a user-media mount root.
  // A removable-flagged device mounted at /var, /home/<user>/data or any
  // other system location is in use by the system and must never be
  // unmounted from here, whatever its removable/hotplug flags say.
  if (!(dev.removable || dev.hotplug)) return false;
  if (dev.mountpoint) {
    // A bare /media, /run/media or /mnt is a system mount root, and a
    // non-removable disk mounted under /mnt is system storage: neither
    // may be unmounted here. Only removable/hotplug media mounted in a
    // per-device subdirectory of a user-media root is eligible.
    return /^\/(media|run\/media|mnt)\/[^/]/.test(dev.mountpoint);
  }
  return true;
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
    .map(g => {
      const all = [...new Set(g.paths)].sort();
      // Cap the path list carried to the renderer (one group can hold
      // 100k identical files); count and reclaimable cover every copy.
      return { ...g, paths: all.slice(0, 100), pathsTruncated: all.length > 100,
        count: all.length, reclaimable: g.size * (all.length - 1) };
    })
    .filter(g => g.count > 1)
    .sort((a, b) => b.reclaimable - a.reclaimable);
}

// Cleanup plan items: drop exact duplicates and any item already covered
// by a selected ancestor (removing the ancestor removes it too, so keeping
// both double-counts freed bytes and makes the second removal fail).
// Byte counts are sanitized here and recomputed from disk by the caller;
// a renderer-supplied number is never trusted.
function dedupeCleanItems(items) {
  const seen = new Set();
  const clean = [];
  for (const i of items || []) {
    if (!i || typeof i.path !== 'string' || i.path.length > 4096) continue;
    // Normalize spelling variants (/a/, /a//b, /a/./b) or the same item
    // survives dedupe twice and ancestor coverage is bypassed.
    const normalized = path.resolve(i.path);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    clean.push({ label: String(i.label || '').slice(0, 200), path: normalized,
      bytes: Number.isFinite(i.bytes) && i.bytes > 0 ? Math.floor(i.bytes) : 0 });
  }
  clean.sort((a, b) => a.path.length - b.path.length);
  return clean.filter((item, idx) =>
    !clean.slice(0, idx).some(parent => item.path.startsWith(parent.path + path.sep)));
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

/* ---- Insights: usage history, trend/projection, low-space alerts,
   exportable reports, finder selection (pure logic, no I/O) ---- */
const DAY_MS = 86400000;
const DEFAULT_ALERT_SETTINGS = { enabled: true, warnPercent: 85, criticalPercent: 95, minFreeBytes: 0 };
function sanitizeAlertSettings(input) {
  const s = input && typeof input === 'object' ? input : {};
  let warn = Number.isFinite(Number(s.warnPercent)) ? clamp(Math.round(Number(s.warnPercent)), 50, 99) : 85;
  let crit = Number.isFinite(Number(s.criticalPercent)) ? clamp(Math.round(Number(s.criticalPercent)), 51, 100) : 95;
  if (crit <= warn) crit = Math.min(100, warn + 1);
  if (crit <= warn) warn = crit - 1;
  const minFree = Number(s.minFreeBytes);
  return { enabled: s.enabled !== false, warnPercent: warn, criticalPercent: crit,
    minFreeBytes: Number.isFinite(minFree) && minFree > 0 ? Math.min(Math.floor(minFree), 16 * 1024 ** 4) : 0 };
}
function evaluateAlerts(filesystems, settingsInput) {
  const settings = sanitizeAlertSettings(settingsInput);
  if (!settings.enabled) return [];
  const alerts = [];
  for (const f of filesystems || []) {
    if (!f || typeof f.mount !== 'string' || !(f.total > 0)) continue;
    if (isReadOnlyFs(f)) continue; // ISO/UDF/ro mounts can never free space
    const pct = percent(f.used, f.total);
    let level = null, reason = '';
    if (pct >= settings.criticalPercent) { level = 'critical'; reason = `${pct}% used (critical threshold ${settings.criticalPercent}%)`; }
    else if (pct >= settings.warnPercent) { level = 'warning'; reason = `${pct}% used (warning threshold ${settings.warnPercent}%)`; }
    if (settings.minFreeBytes > 0 && f.avail < settings.minFreeBytes) {
      const freeReason = `${formatBytes(f.avail)} free (below your ${formatBytes(settings.minFreeBytes)} minimum)`;
      if (!level) { level = 'warning'; reason = freeReason; }
      else reason += '; ' + freeReason;
      if (f.avail === 0) level = 'critical';
    }
    if (f.inodePercent != null && f.inodePercent >= settings.criticalPercent) {
      const r = `inodes ${f.inodePercent}% used`;
      level = 'critical'; reason = reason ? reason + '; ' + r : r;
    } else if (f.inodePercent != null && f.inodePercent >= settings.warnPercent && !level) {
      level = 'warning'; reason = `inodes ${f.inodePercent}% used`;
    }
    if (level) alerts.push({ mount: f.mount, filesystem: String(f.filesystem || ''), level,
      percent: pct, avail: f.avail, total: f.total, used: f.used, reason });
  }
  return alerts.sort((a, b) => (a.level === b.level ? b.percent - a.percent : a.level === 'critical' ? -1 : 1));
}
const ALERT_RANK = { none: 0, warning: 1, critical: 2 };
function alertTransitions(previousLevels, alerts) {
  const prev = previousLevels && typeof previousLevels === 'object' ? previousLevels : {};
  const levels = {}; const notify = [];
  for (const a of alerts || []) {
    levels[a.mount] = a.level;
    if ((ALERT_RANK[a.level] || 0) > (ALERT_RANK[prev[a.mount]] || 0)) notify.push(a);
  }
  return { levels, notify };
}
function sanitizeHistory(input, now = Date.now()) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [mount, entry] of Object.entries(input).slice(0, 512)) {
    if (typeof mount !== 'string' || !mount.startsWith('/') || mount.length > 512) continue;
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.points)) continue;
    const byTime = new Map();
    for (const p of entry.points.slice(-2000)) {
      if (!p || !Number.isFinite(p.t) || p.t <= 0 || p.t > now + DAY_MS) continue;
      if (![p.total, p.used, p.avail].every(v => Number.isFinite(v) && v >= 0) || !(p.total > 0)) continue;
      byTime.set(Math.round(p.t), { t: Math.round(p.t), total: p.total,
        used: Math.min(p.used, p.total), avail: p.avail, percent: percent(p.used, p.total),
        inodePercent: Number.isFinite(p.inodePercent) ? clamp(p.inodePercent, 0, 100) : null });
    }
    const points = [...byTime.values()].sort((a, b) => a.t - b.t).slice(-1000);
    if (points.length) out[mount] = { filesystem: String(entry.filesystem || '').slice(0, 256),
      fstype: String(entry.fstype || '').slice(0, 32), points };
  }
  return out;
}
function appendUsageSnapshot(historyInput, filesystems, now = Date.now(), opts = {}) {
  const minInterval = opts.minIntervalMs != null ? opts.minIntervalMs : 6 * 3600 * 1000;
  const retention = opts.retentionMs != null ? opts.retentionMs : 400 * DAY_MS;
  const history = sanitizeHistory(historyInput, now);
  let changed = false;
  for (const f of filesystems || []) {
    if (!f || typeof f.mount !== 'string' || !f.mount.startsWith('/') || !(f.total > 0)) continue;
    if (isReadOnlyFs(f)) continue; // no trend/projection for ro images
    const entry = history[f.mount] || { filesystem: '', fstype: '', points: [] };
    // A mount point reused by a different filesystem (removable media)
    // must not inherit the previous filesystem's trend.
    if (entry.filesystem && f.filesystem && entry.filesystem !== String(f.filesystem))
      entry.points = [];
    entry.filesystem = String(f.filesystem || '').slice(0, 256);
    entry.fstype = String(f.fstype || '').slice(0, 32);
    const point = { t: now, total: f.total, used: f.used, avail: f.avail,
      percent: percent(f.used, f.total),
      inodePercent: Number.isFinite(f.inodePercent) ? f.inodePercent : null };
    const last = entry.points[entry.points.length - 1];
    if (last && now - last.t < minInterval) {
      // Refresh values in place but keep the original timestamp: moving
      // t forward on every visit would keep a frequently-opened app at
      // one point forever and no trend would ever form.
      if (last.used !== point.used || last.total !== point.total ||
          last.avail !== point.avail || last.inodePercent !== point.inodePercent) {
        entry.points[entry.points.length - 1] = { ...point, t: last.t }; changed = true;
      }
    } else { entry.points.push(point); changed = true; }
    entry.points = entry.points.filter(p => now - p.t <= retention).slice(-1000);
    history[f.mount] = entry;
  }
  return { history, changed };
}
function trendProjection(pointsInput, now = Date.now()) {
  const points = (pointsInput || []).filter(p => p && Number.isFinite(p.t) && Number.isFinite(p.used))
    .slice().sort((a, b) => a.t - b.t);
  const base = { points: points.length, spanDays: 0, slopeBytesPerDay: null,
    delta7Days: null, delta30Days: null, projectedUsed30Days: null, projectedUsed90Days: null,
    daysToFull: null, fullDate: null, confidence: 'insufficient', r2: null,
    reason: 'Keep DiskForge in use: a trend needs snapshots at least a day apart.' };
  if (points.length < 2) return base;
  const first = points[0], last = points[points.length - 1];
  const spanDays = (last.t - first.t) / DAY_MS;
  base.spanDays = Math.round(spanDays * 10) / 10;
  const deltaNear = days => {
    const target = last.t - days * DAY_MS;
    let best = null;
    for (const p of points) if (!best || Math.abs(p.t - target) < Math.abs(best.t - target)) best = p;
    return best && Math.abs(best.t - target) <= 2 * DAY_MS && best.t < last.t ? last.used - best.used : null;
  };
  base.delta7Days = deltaNear(7); base.delta30Days = deltaNear(30);
  if (spanDays < 1) return base;
  // Least-squares slope of used bytes against days since the first point.
  const xs = points.map(p => (p.t - first.t) / DAY_MS), ys = points.map(p => p.used);
  const mx = xs.reduce((a, v) => a + v, 0) / xs.length;
  const my = ys.reduce((a, v) => a + v, 0) / ys.length;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; }
  if (!sxx) return base;
  const slope = sxy / sxx;
  const r2 = syy > 0 ? clamp((sxy * sxy) / (sxx * syy), 0, 1) : 1;
  base.slopeBytesPerDay = Math.round(slope);
  base.r2 = Math.round(r2 * 100) / 100;
  base.projectedUsed30Days = Math.max(0, Math.round(last.used + slope * 30));
  base.projectedUsed90Days = Math.max(0, Math.round(last.used + slope * 90));
  if (slope > 0 && Number.isFinite(last.avail)) {
    base.daysToFull = Math.floor(last.avail / slope);
    base.fullDate = last.t + base.daysToFull * DAY_MS;
  }
  base.confidence = points.length >= 8 && spanDays >= 14 && r2 >= 0.6 ? 'good'
    : points.length >= 3 && spanDays >= 3 ? 'fair' : 'early';
  base.reason = slope > 0 ? 'Projection extends the recent growth rate; it is an estimate, not a promise.'
    : slope < 0 ? 'Usage is shrinking at the recent rate, so no fill date is projected.'
    : 'Usage is flat at the recent rate, so no fill date is projected.';
  return base;
}
function csvCell(value) {
  let s = value == null ? '' : String(value);
  // Spreadsheet formula injection: a mount/path starting with = + - @ or a
  // control char must stay text when the CSV is opened in a spreadsheet.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function buildReport(input = {}) {
  const generatedAt = Number.isFinite(input.generatedAt) ? input.generatedAt : Date.now();
  const settings = sanitizeAlertSettings(input.settings);
  const filesystems = (input.filesystems || []).map(f => ({
    mount: String(f.mount || ''), filesystem: String(f.filesystem || ''), fstype: String(f.fstype || ''),
    totalBytes: f.total || 0, usedBytes: f.used || 0, freeBytes: f.avail || 0,
    usedPercent: percent(f.used, f.total),
    inodePercent: Number.isFinite(f.inodePercent) ? f.inodePercent : null }));
  const history = sanitizeHistory(input.history, generatedAt);
  const trends = Object.entries(history).map(([mount, e]) => ({ mount,
    filesystem: e.filesystem, fstype: e.fstype, snapshots: e.points.length,
    firstSnapshot: e.points[0] ? new Date(e.points[0].t).toISOString() : null,
    lastSnapshot: e.points.length ? new Date(e.points[e.points.length - 1].t).toISOString() : null,
    ...trendProjection(e.points, generatedAt),
    fullDate: (() => { const p = trendProjection(e.points, generatedAt);
      return p.fullDate ? new Date(p.fullDate).toISOString() : null; })() }));
  return { app: 'DiskForge', version: String(input.version || ''), owner: 'A.R.J',
    generatedAt: new Date(generatedAt).toISOString(), alertSettings: settings,
    alerts: evaluateAlerts(input.filesystems || [], settings), filesystems, trends,
    finders: input.finders && typeof input.finders === 'object' ? input.finders : null };
}
function reportToCsv(report) {
  const lines = [['DiskForge storage report'], ['Generated', report.generatedAt],
    ['Version', report.version], [],
    ['Mount', 'Filesystem', 'Type', 'Total bytes', 'Used bytes', 'Free bytes', 'Used %', 'Inode %', 'Alert']];
  const alertByMount = new Map((report.alerts || []).map(a => [a.mount, a]));
  for (const f of report.filesystems || []) {
    const a = alertByMount.get(f.mount);
    lines.push([f.mount, f.filesystem, f.fstype, f.totalBytes, f.usedBytes, f.freeBytes,
      f.usedPercent, f.inodePercent == null ? '' : f.inodePercent,
      a ? `${a.level}: ${a.reason}` : '']);
  }
  lines.push([], ['Trend and projection'],
    ['Mount', 'Snapshots', 'Span days', 'Growth bytes/day', 'Change 7d bytes', 'Change 30d bytes',
     'Projected used 30d bytes', 'Projected used 90d bytes', 'Days to full', 'Projected full date', 'Confidence']);
  for (const t of report.trends || []) {
    lines.push([t.mount, t.snapshots, t.spanDays, t.slopeBytesPerDay == null ? '' : t.slopeBytesPerDay,
      t.delta7Days == null ? '' : t.delta7Days, t.delta30Days == null ? '' : t.delta30Days,
      t.projectedUsed30Days == null ? '' : t.projectedUsed30Days,
      t.projectedUsed90Days == null ? '' : t.projectedUsed90Days,
      t.daysToFull == null ? '' : t.daysToFull, t.fullDate || '', t.confidence]);
  }
  if (report.finders) {
    const fd = report.finders;
    lines.push([], ['Finders'], ['Folder', fd.root || ''], ['Minimum age days', fd.minAgeDays == null ? '' : fd.minAgeDays],
      ['Empty folders', fd.emptyDirCount == null ? '' : fd.emptyDirCount],
      ['Broken symbolic links', fd.brokenLinkCount == null ? '' : fd.brokenLinkCount],
      ['Largest-by-age files', fd.oldFileCount == null ? '' : fd.oldFileCount],
      ['Largest-by-age bytes', fd.oldFileBytes == null ? '' : fd.oldFileBytes],
      ['Scan truncated', fd.truncated ? 'yes' : 'no'], ['Unreadable items', fd.errors == null ? '' : fd.errors]);
  }
  return lines.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
function dedupeFinderSelection(items) {
  const seen = new Set(); const clean = [];
  for (const i of items || []) {
    if (!i || typeof i.path !== 'string' || i.path.length > 4096 || i.path.includes('\0')) continue;
    const normalized = path.resolve(i.path);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    clean.push({ ...i, path: normalized });
  }
  clean.sort((a, b) => a.path.length - b.path.length);
  return clean.filter((item, idx) =>
    !clean.slice(0, idx).some(parent => item.path.startsWith(parent.path + path.sep)));
}

module.exports = { formatBytes, clamp, percent, parseDf, parseDfInodes, mergeInodes,
  isReadOnlyFs, isListableMount, parseMountInfo, annotateReadOnly,
  validateDevicePath, flattenLsblk, isRemovableMedia, parseSmart,
  categoryForName, extensionOf, cleanRoots, isSafeCleanTarget, isSafeScanRoot,
  treemapLayout, duplicateGroups, dedupeCleanItems, benchmarkStats, usageBand, sortBySizeDesc,
  createUtf8Decoder, DEFAULT_ALERT_SETTINGS, sanitizeAlertSettings, evaluateAlerts,
  alertTransitions, sanitizeHistory, appendUsageSnapshot, trendProjection,
  csvCell, buildReport, reportToCsv, dedupeFinderSelection };
