'use strict';
// DiskForge Node scan engine. Used as fallback when the Rust helper
// is missing or fails, and as the measured baseline for the Rust assessment.
// Symlinks are never followed. Permission errors are counted, never hidden.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const core = require('./core');

const MAX_FILES = 300000;
const MAX_DEPTH = 40;
const OLD_AGE_MS = 90 * 24 * 3600 * 1000;
const OLD_MIN_BYTES = 10 * 1024 * 1024;
const MAX_ENTRIES = 1000000; // dirs/symlinks/hardlinks must not bypass file caps
const PSEUDO_DIRS = new Set(['/proc', '/sys', '/dev']);

async function analyze(root, opts = {}) {
  const maxFiles = Math.min(opts.maxFiles || MAX_FILES, MAX_FILES);
  const onProgress = opts.onProgress || (() => {});
  const token = opts.token || { cancelled: false };
  const now = opts.now || Date.now();
  let totalBytes = 0, fileCount = 0, dirCount = 0, errors = 0, symlinks = 0, hardlinks = 0;
  const seenInodes = new Set(); // dev:ino of multi-link files already counted
  let truncated = false, entriesSeen = 0;
  const largest = [];
  const oldLarge = [];
  const byCategory = new Map();
  const byExtension = new Map();
  const dirSizes = new Map(); // dir path -> bytes (all ancestors up to root)
  const stack = [{ dir: root, depth: 0 }];
  const pushTop = (list, item, cap) => {
    list.push(item);
    if (list.length > cap * 2) { list.sort((a, b) => b.bytes - a.bytes); list.length = cap; }
  };
  while (stack.length) {
    if (token.cancelled) return { cancelled: true, root, fileCount, totalBytes, errors };
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { errors++; continue; }
    dirCount++;
    for (const e of entries) {
      if (token.cancelled) return { cancelled: true, root, fileCount, totalBytes, errors };
      if (++entriesSeen > MAX_ENTRIES) { truncated = true; stack.length = 0; break; }
      const full = path.join(dir, e.name);
      if (e.isDirectory() && PSEUDO_DIRS.has(full)) continue; // scanning / must not walk proc/sys/dev
      if (e.isSymbolicLink()) { symlinks++; continue; }
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH) stack.push({ dir: full, depth: depth + 1 });
        else truncated = true; // deeper files exist but are not counted: say so
        continue;
      }
      if (!e.isFile()) continue;
      let st;
      try { st = await fsp.lstat(full); } catch { errors++; continue; }
      // A hard link is the same file under another name: counting it again
      // overstates used space (and duplicate reclaimable space) by its size.
      if (st.nlink > 1) {
        const key = st.dev + ':' + st.ino;
        if (seenInodes.has(key)) { hardlinks++; continue; }
        seenInodes.add(key);
      }
      if (fileCount >= maxFiles) { truncated = true; stack.length = 0; break; }
      fileCount++;
      totalBytes += st.size;
      const cat = core.categoryForName(e.name);
      const c = byCategory.get(cat) || { label: cat, bytes: 0, files: 0 };
      c.bytes += st.size; c.files++; byCategory.set(cat, c);
      let ext = core.extensionOf(e.name);
      if (!byExtension.has(ext) && byExtension.size >= 5000) ext = '(other)';
      const x = byExtension.get(ext) || { label: ext, bytes: 0, files: 0 };
      x.bytes += st.size; x.files++; byExtension.set(ext, x);
      pushTop(largest, { path: full, bytes: st.size, mtimeMs: Math.round(st.mtimeMs) }, 50);
      if (st.size >= OLD_MIN_BYTES && now - st.mtimeMs > OLD_AGE_MS) {
        pushTop(oldLarge, { path: full, bytes: st.size, mtimeMs: Math.round(st.mtimeMs) }, 50);
      }
      // Credit every ancestor directory up to (and including) root's children.
      let ancestor = dir;
      const rootPrefix = root === path.sep ? root : root + path.sep;
      while (ancestor !== root && ancestor.startsWith(rootPrefix)) {
        dirSizes.set(ancestor, (dirSizes.get(ancestor) || 0) + st.size);
        ancestor = path.dirname(ancestor);
      }
      if (fileCount % 2000 === 0) {
        onProgress({ files: fileCount, bytes: totalBytes });
        await new Promise(r => setImmediate(r));
      }
    }
  }
  largest.sort((a, b) => b.bytes - a.bytes);
  oldLarge.sort((a, b) => b.bytes - a.bytes);
  const allFolders = [...dirSizes.entries()]
    .map(([p, bytes]) => ({ path: p, label: path.basename(p), bytes }))
    .sort((a, b) => b.bytes - a.bytes);
  const folders = allFolders.slice(0, 40);
  // Top-level children for the treemap, from all folders (not the top 40,
  // which could omit a top-level folder ranked below nested ones).
  const topLevel = allFolders.filter(f => path.dirname(f.path) === root);
  return {
    cancelled: false, root, totalBytes, fileCount, dirCount, errors, symlinks, hardlinks, truncated,
    largestFiles: largest.slice(0, 50), oldLargeFiles: oldLarge.slice(0, 50),
    largestFolders: folders, topLevel,
    byCategory: core.sortBySizeDesc([...byCategory.values()]),
    byExtension: core.sortBySizeDesc([...byExtension.values()]).slice(0, 20),
    engine: 'Node fallback',
  };
}

async function hashFile(file, token) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
    stream.on('data', d => {
      if (token && token.cancelled) { stream.destroy(); reject(new Error('cancelled')); return; }
      hash.update(d);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function findDuplicates(root, opts = {}) {
  const minSize = Math.max(1, opts.minSize || 1024);
  const maxFiles = Math.min(opts.maxFiles || 200000, 200000);
  const maxHashBytes = opts.maxHashBytes || 4 * 1024 * 1024 * 1024;
  const onProgress = opts.onProgress || (() => {});
  const token = opts.token || { cancelled: false };
  const bySize = new Map();
  const seenInodes = new Set();
  let scanned = 0, errors = 0, truncated = false, entriesSeen = 0;
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    if (token.cancelled) return { cancelled: true, root, scanned, errors };
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { errors++; continue; }
    for (const e of entries) {
      if (token.cancelled) return { cancelled: true, root, scanned, errors };
      if (++entriesSeen > MAX_ENTRIES) { truncated = true; stack.length = 0; break; }
      const full = path.join(dir, e.name);
      if (e.isDirectory() && PSEUDO_DIRS.has(full)) continue;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH) stack.push({ dir: full, depth: depth + 1 });
        else truncated = true;
        continue;
      }
      if (!e.isFile()) continue;
      let st;
      try { st = await fsp.lstat(full); } catch { errors++; continue; }
      if (st.size < minSize) continue;
      if (st.nlink > 1) {
        const key = st.dev + ':' + st.ino;
        if (seenInodes.has(key)) continue; // same file, not a reclaimable copy
        seenInodes.add(key);
      }
      if (scanned >= maxFiles) { truncated = true; stack.length = 0; break; }
      scanned++;
      if (!bySize.has(st.size)) bySize.set(st.size, []);
      bySize.get(st.size).push(full);
      if (scanned % 2000 === 0) onProgress({ phase: 'scan', files: scanned });
    }
  }
  const candidates = [];
  for (const [size, paths] of bySize) if (paths.length > 1) {
    for (const p of paths) candidates.push({ path: p, size });
  }
  const hashed = [];
  let hashedBytes = 0, hashErrors = 0;
  for (let i = 0; i < candidates.length; i++) {
    if (token.cancelled) return { cancelled: true, root, scanned, errors };
    const c = candidates[i];
    if (hashedBytes + c.size > maxHashBytes) { truncated = true; continue; }
    try {
      // A file that changed size since the walk must not be grouped under
      // its old size with a hash of new content.
      const before = await fsp.lstat(c.path);
      if (!before.isFile() || before.isSymbolicLink() || before.size !== c.size) {
        hashErrors++; continue;
      }
      const hash = await hashFile(c.path, token);
      const after = await fsp.lstat(c.path);
      if (after.size !== c.size || after.mtimeMs !== before.mtimeMs) {
        hashErrors++; continue;
      }
      hashed.push({ path: c.path, size: c.size, hash });
      hashedBytes += c.size;
    } catch (e) {
      if (token.cancelled) return { cancelled: true, root, scanned, errors };
      hashErrors++;
    }
    if (i % 25 === 0) onProgress({ phase: 'hash', files: i, total: candidates.length, bytes: hashedBytes });
  }
  const allGroups = core.duplicateGroups(hashed, minSize);
  const groups = allGroups.slice(0, 200);
  return { cancelled: false, root, minSize, scanned, candidates: candidates.length,
    hashed: hashed.length, hashedBytes, errors: errors + hashErrors, truncated,
    groups, totalGroups: allGroups.length, groupsTruncated: allGroups.length > groups.length,
    reclaimable: allGroups.reduce((a, g) => a + g.reclaimable, 0),
    engine: 'Node fallback' };
}

async function dirSize(root, token = { cancelled: false }) {
  let bytes = 0, files = 0, errors = 0;
  // Never follow a symlinked root: sizing ~/.cache/<item> must not walk
  // wherever a swapped-in link points.
  const rootStat = await fsp.lstat(root).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink()) return { path: root, bytes: 0, files: 0, errors: 1 };
  if (rootStat.isFile()) return { path: root, bytes: rootStat.size, files: 1, errors: 0 };
  const seenInodes = new Set();
  const stack = [root];
  let guard = 0, entriesSeen = 0;
  while (stack.length && guard++ < 500000) {
    if (token.cancelled) break;
    const dir = stack.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch {
      try {
        const st = await fsp.lstat(dir);
        if (st.isFile() && !st.isSymbolicLink()) { bytes += st.size; files++; }
      } catch { errors++; }
      continue;
    }
    for (const e of entries) {
      if (token.cancelled) break;
      if (++entriesSeen > MAX_ENTRIES) { errors++; stack.length = 0; break; }
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory() && PSEUDO_DIRS.has(full)) continue;
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try {
          const st = await fsp.lstat(full);
          if (st.nlink > 1) {
            const key = st.dev + ':' + st.ino;
            if (seenInodes.has(key)) continue;
            seenInodes.add(key);
          }
          bytes += st.size; files++;
        } catch { errors++; }
      }
    }
  }
  if (stack.length) errors++; // guard exhausted: size is a lower bound, not exact
  return { path: root, bytes, files, errors };
}

/* ---- Finders: empty folders, broken symbolic links, largest-by-age.
   Read-only; symbolic links are never followed. A folder counts as empty
   only when its whole subtree holds no file, link, or other non-folder
   entry and every part could be read: an unreadable or too-deep subtree
   is never claimed empty. ---- */
async function finders(root, opts = {}) {
  const minAgeDays = [0, 30, 90, 180, 365].includes(opts.minAgeDays) ? opts.minAgeDays : 90;
  const now = opts.now || Date.now();
  const token = opts.token || { cancelled: false };
  const onProgress = opts.onProgress || (() => {});
  const maxEntries = Math.min(opts.maxEntries || MAX_ENTRIES, MAX_ENTRIES);
  let errors = 0, truncated = false, entriesSeen = 0, fileCount = 0, dirCount = 0;
  const brokenLinks = []; let brokenLinkCount = 0;
  const oldFiles = []; let oldFileCount = 0, oldFileBytes = 0;
  const seenInodes = new Set();
  const dirs = []; // preorder; reversed later so children resolve first
  const dirInfo = new Map();
  const stack = [{ dir: root, depth: 0 }];
  const rootStat = await fsp.lstat(root).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink())
    throw new Error('The chosen folder does not exist or is not a readable directory.');
  dirInfo.set(root, { hasNonDir: false, childDirs: [], unreadable: false,
    dev: rootStat.dev, ino: rootStat.ino, mtimeMs: Math.round(rootStat.mtimeMs) });
  dirs.push(root);
  while (stack.length) {
    if (token.cancelled) return { cancelled: true, root };
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { errors++; const info = dirInfo.get(dir); if (info) info.unreadable = true; continue; }
    dirCount++;
    const info = dirInfo.get(dir);
    for (const e of entries) {
      if (token.cancelled) return { cancelled: true, root };
      if (++entriesSeen > maxEntries) { truncated = true; info.hasNonDir = true;
        for (const pending of stack) { const pi = dirInfo.get(pending.dir); if (pi) pi.unreadable = true; }
        stack.length = 0; break; }
      const full = path.join(dir, e.name);
      if (e.isDirectory() && PSEUDO_DIRS.has(full)) { info.hasNonDir = true; continue; }
      if (e.isSymbolicLink()) {
        info.hasNonDir = true;
        const st = await fsp.lstat(full).catch(() => null);
        if (!st) { errors++; continue; }
        let target = '';
        try { target = await fsp.readlink(full); } catch { errors++; continue; }
        try { await fsp.stat(full); }
        catch (err) {
          if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(err.code)) {
            brokenLinkCount++;
            if (brokenLinks.length < 1000) brokenLinks.push({ kind: 'broken-link', path: full,
              target: String(target).slice(0, 1024),
              reason: err.code === 'ELOOP' ? 'link loop' : 'target missing',
              bytes: 0, mtimeMs: Math.round(st.mtimeMs), dev: st.dev, ino: st.ino });
          } else errors++; // e.g. permission: cannot claim it is broken
        }
        continue;
      }
      if (e.isDirectory()) {
        if (depth >= MAX_DEPTH) { truncated = true; info.hasNonDir = true; continue; }
        const st = await fsp.lstat(full).catch(() => null);
        if (!st) { errors++; info.hasNonDir = true; continue; }
        info.childDirs.push(full);
        dirInfo.set(full, { hasNonDir: false, childDirs: [], unreadable: false,
          dev: st.dev, ino: st.ino, mtimeMs: Math.round(st.mtimeMs) });
        dirs.push(full);
        stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      info.hasNonDir = true;
      if (!e.isFile()) continue;
      const st = await fsp.lstat(full).catch(() => null);
      if (!st) { errors++; continue; }
      if (st.nlink > 1) {
        const key = st.dev + ':' + st.ino;
        if (seenInodes.has(key)) continue;
        seenInodes.add(key);
      }
      fileCount++;
      const ageDays = Math.floor((now - st.mtimeMs) / 86400000);
      if (ageDays >= minAgeDays) {
        oldFileCount++; oldFileBytes += st.size;
        oldFiles.push({ kind: 'old-file', path: full, bytes: st.size,
          mtimeMs: Math.round(st.mtimeMs), ageDays,
          score: st.size * Math.min(Math.max(ageDays, 1), 3650), dev: st.dev, ino: st.ino });
        if (oldFiles.length > 400) {
          oldFiles.sort((a, b) => b.score - a.score); oldFiles.length = 200;
        }
      }
      if (fileCount % 2000 === 0) {
        onProgress({ files: fileCount, bytes: oldFileBytes });
        await new Promise(r => setImmediate(r));
      }
    }
  }
  const empty = new Map();
  for (let i = dirs.length - 1; i >= 0; i--) {
    const d = dirs[i]; const info = dirInfo.get(d);
    empty.set(d, !info.hasNonDir && !info.unreadable &&
      info.childDirs.every(c => empty.get(c) === true));
  }
  const emptyDirsAll = dirs.filter(d => d !== root && empty.get(d))
    .map(d => { const info = dirInfo.get(d);
      return { kind: 'empty-dir', path: d, bytes: 0, mtimeMs: info.mtimeMs,
        dev: info.dev, ino: info.ino,
        nestedEmpty: info.childDirs.length > 0 }; })
    .sort((a, b) => a.path.localeCompare(b.path));
  oldFiles.sort((a, b) => b.score - a.score);
  return { cancelled: false, root, minAgeDays, fileCount, dirCount, errors, truncated,
    emptyDirs: emptyDirsAll.slice(0, 200), emptyDirCount: emptyDirsAll.length,
    emptyDirsTruncated: emptyDirsAll.length > 200,
    brokenLinks: brokenLinks.slice(0, 200), brokenLinkCount,
    brokenLinksTruncated: brokenLinkCount > 200,
    oldFiles: oldFiles.slice(0, 100), oldFileCount, oldFileBytes,
    oldFilesTruncated: oldFileCount > 100, engine: 'Node finder' };
}

// Re-verify one finder item immediately before it is moved to trash:
// same device+inode as scanned, still inside the scanned root, and
// still exactly what the preview claimed (empty / broken / unchanged).
async function verifyFinderItem(item, root) {
  const fail = error => ({ ok: false, error });
  if (!item || typeof item.path !== 'string' || typeof root !== 'string') return fail('Invalid item.');
  const resolvedRoot = path.resolve(root), resolved = path.resolve(item.path);
  const rootPrefix = resolvedRoot === path.sep ? resolvedRoot : resolvedRoot + path.sep;
  if (resolved === resolvedRoot || !resolved.startsWith(rootPrefix))
    return fail('Item is outside the scanned folder. Scan again.');
  if (!core.isSafeScanRoot(resolved)) return fail('Item is in a location that cannot be touched.');
  const st = await fsp.lstat(resolved).catch(() => null);
  if (!st) return fail('Item no longer exists.');
  if (item.dev != null && (st.dev !== item.dev || st.ino !== item.ino))
    return fail('Item changed since the scan. Scan again.');
  if (item.kind === 'empty-dir') {
    if (!st.isDirectory() || st.isSymbolicLink()) return fail('Folder changed since the scan. Scan again.');
    const rootStat = await fsp.lstat(resolvedRoot).catch(() => null);
    if (rootStat && st.dev !== rootStat.dev)
      return fail('Folder is a mounted filesystem, so it was not moved.');
    const stack = [resolved]; let seen = 0;
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
      catch { return fail('Folder can no longer be read fully, so it was not moved.'); }
      for (const e of entries) {
        if (++seen > 100000) return fail('Folder grew too large to verify, so it was not moved.');
        if (!e.isDirectory() || e.isSymbolicLink())
          return fail('Folder is no longer empty, so it was not moved. Scan again.');
        stack.push(path.join(dir, e.name));
      }
    }
    return { ok: true, path: resolved };
  }
  if (item.kind === 'broken-link') {
    if (!st.isSymbolicLink()) return fail('Link changed since the scan. Scan again.');
    const target = await fsp.readlink(resolved).catch(() => null);
    if (target == null || String(target).slice(0, 1024) !== item.target)
      return fail('Link target changed since the scan. Scan again.');
    try { await fsp.stat(resolved); return fail('Link target exists now, so it was not moved. Scan again.'); }
    catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(err.code))
        return fail('Link can no longer be verified, so it was not moved.');
    }
    return { ok: true, path: resolved };
  }
  if (item.kind === 'old-file') {
    if (!st.isFile() || st.isSymbolicLink()) return fail('File changed since the scan. Scan again.');
    if (st.size !== item.bytes || Math.round(st.mtimeMs) !== item.mtimeMs)
      return fail('File changed since the scan. Scan again.');
    return { ok: true, path: resolved };
  }
  return fail('Unknown finder item.');
}

// True when root is, or contains, a mount point (nested or bind mount),
// or when that cannot be verified. Cleanup must refuse such a tree:
// recursive removal would delete the mounted filesystem's contents, not
// cache. Bind mounts share the device id, so mountinfo is checked too.
async function hasForeignMount(root) {
  const resolved = path.resolve(root);
  try {
    const info = await fsp.readFile('/proc/self/mountinfo', 'utf8');
    for (const line of info.split('\n')) {
      const fields = line.split(' ');
      if (fields.length < 5) continue;
      const mp = fields[4].replace(/\\(040|011|012|134)/g,
        (m, o) => ({ '040': ' ', '011': '\t', '012': '\n', '134': '\\' }[o]));
      if (mp === resolved || mp.startsWith(resolved + path.sep)) return true;
    }
  } catch { /* mountinfo unavailable: device walk below still applies */ }
  const rootStat = await fsp.lstat(resolved).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink()) return true;
  if (!rootStat.isDirectory()) return false;
  const stack = [resolved]; let seen = 0;
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { return true; } // unreadable subtree cannot be verified mount-free
    for (const e of entries) {
      if (++seen > MAX_ENTRIES) return true;
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      const st = await fsp.lstat(full).catch(() => null);
      if (!st) return true;
      if (st.dev !== rootStat.dev) return true;
      stack.push(full);
    }
  }
  return false;
}

module.exports = { analyze, findDuplicates, dirSize, hashFile, finders, verifyFinderItem, hasForeignMount, MAX_FILES };
