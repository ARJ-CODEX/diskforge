'use strict';
// DiskForge Node scan engine by A.R.J. Used as fallback when the Rust helper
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

async function analyze(root, opts = {}) {
  const maxFiles = Math.min(opts.maxFiles || MAX_FILES, MAX_FILES);
  const onProgress = opts.onProgress || (() => {});
  const token = opts.token || { cancelled: false };
  const now = opts.now || Date.now();
  let totalBytes = 0, fileCount = 0, dirCount = 0, errors = 0, symlinks = 0;
  let truncated = false;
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
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) { symlinks++; continue; }
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!e.isFile()) continue;
      let st;
      try { st = await fsp.lstat(full); } catch { errors++; continue; }
      if (fileCount >= maxFiles) { truncated = true; stack.length = 0; break; }
      fileCount++;
      totalBytes += st.size;
      const cat = core.categoryForName(e.name);
      const c = byCategory.get(cat) || { label: cat, bytes: 0, files: 0 };
      c.bytes += st.size; c.files++; byCategory.set(cat, c);
      const ext = core.extensionOf(e.name);
      const x = byExtension.get(ext) || { label: ext, bytes: 0, files: 0 };
      x.bytes += st.size; x.files++; byExtension.set(ext, x);
      pushTop(largest, { path: full, bytes: st.size, mtimeMs: Math.round(st.mtimeMs) }, 50);
      if (st.size >= OLD_MIN_BYTES && now - st.mtimeMs > OLD_AGE_MS) {
        pushTop(oldLarge, { path: full, bytes: st.size, mtimeMs: Math.round(st.mtimeMs) }, 50);
      }
      // Credit every ancestor directory up to (and including) root's children.
      let ancestor = dir;
      while (ancestor !== root && ancestor.startsWith(root + path.sep)) {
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
  const folders = [...dirSizes.entries()]
    .map(([p, bytes]) => ({ path: p, label: path.basename(p), bytes }))
    .sort((a, b) => b.bytes - a.bytes).slice(0, 40);
  // Top-level children for the treemap.
  const topLevel = folders.filter(f => path.dirname(f.path) === root);
  return {
    cancelled: false, root, totalBytes, fileCount, dirCount, errors, symlinks, truncated,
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
  let scanned = 0, errors = 0, truncated = false;
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    if (token.cancelled) return { cancelled: true, root, scanned, errors };
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { errors++; continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (depth < MAX_DEPTH) stack.push({ dir: full, depth: depth + 1 }); continue; }
      if (!e.isFile()) continue;
      let st;
      try { st = await fsp.lstat(full); } catch { errors++; continue; }
      if (st.size < minSize) continue;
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
      const hash = await hashFile(c.path, token);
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
  const stack = [root];
  let guard = 0;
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
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try { bytes += (await fsp.lstat(full)).size; files++; } catch { errors++; }
      }
    }
  }
  return { path: root, bytes, files, errors };
}

module.exports = { analyze, findDuplicates, dirSize, hashFile, MAX_FILES };
