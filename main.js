'use strict';
// DiskForge main process. Sandboxed renderer, narrow validated IPC,
// no shell anywhere: every external tool is spawned with an argument array.
const { app, BrowserWindow, ipcMain, shell, dialog, Notification } = require('electron');
const { installBackLaw, killChildrenAndWait, waitUntil, killChildTree, watchChildExit } = require('./back-law');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const core = require('./core');
const scan = require('./scan');

const HOME = os.homedir();
const children = new Set();
const plans = new Map();
let win = null;
let activeJob = null; // {id, kind, token, child}
let lastDevices = [];
let lastDupePaths = new Map(); // path -> {size, hash, siblings} from latest dupes scan
let cleanupScanBusy = false;
let lastFinderItems = new Map(); // path -> item from latest finder scan
let lastFinderRoot = '';
let lastFinderSummary = null;
let smartBusy = false;
let jobSeq = 0;

function scannerPath() {
  const packaged = process.resourcesPath && path.join(process.resourcesPath, 'diskforge-scan');
  if (packaged && fs.existsSync(packaged)) return packaged;
  const local = path.join(__dirname, 'bin', 'diskforge-scan');
  return fs.existsSync(local) ? local : null;
}
function findTool(candidates) {
  for (const c of candidates) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch {}
  }
  return null;
}
function run(cmd, args, timeoutMs = 20000) {
  return new Promise(resolve => {
    let out = '', err = '', outBytes = 0, done = false, child;
    const outDec = core.createUtf8Decoder(), errDec = core.createUtf8Decoder();
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true }); }
    catch (e) { return resolve({ code: -1, out, err: String(e) }); }
    children.add(child);
    let hardTimer = null;
    const timer = setTimeout(() => {
      killChildTree(child, 'SIGKILL');
      hardTimer = setTimeout(() => finish(-1), 1500);
    }, timeoutMs);
    const cancelExitWatch = watchChildExit(child, code => finish(code));
    child.stdout.on('data', d => {
      // Truncated tool output parsed as complete is false data (empty
      // device list, partial filesystems): fail the call instead.
      outBytes += d.length;
      if (outBytes > 8_000_000) { killChildTree(child, 'SIGKILL'); return finish(-1, 'Tool output too large.'); }
      out += outDec.push(d);
    });
    child.stderr.on('data', d => {
      if (err.length >= 200_000) return;
      let s = errDec.push(d).slice(0, 200_000 - err.length);
      // Never leave a lone high surrogate when the cap cuts a pair in half.
      if (/[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
      err += s;
    });
    child.on('error', e => finish(-1, String(e)));
    child.on('close', code => finish(code == null ? -1 : code));
    function finish(code, e) {
      if (done) return; done = true;
      clearTimeout(timer); if (hardTimer) clearTimeout(hardTimer);
      cancelExitWatch(); children.delete(child);
      out += outDec.end(); err += errDec.end();
      resolve({ code, out, err: e || err });
    }
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function sendProgress(payload) {
  if (win && !win.isDestroyed()) win.webContents.send('df:progress', payload);
}

// Run the Rust helper, streaming progress lines; resolves with the result
// object, {cancelled:true}, or null (caller falls back to Node).
function runScanner(args, job, timeoutMs = 600000) {
  return new Promise(resolve => {
    const bin = scannerPath();
    if (!bin) return resolve(null);
    let child, buffer = '', result = null, done = false;
    const dec = core.createUtf8Decoder();
    try { child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true }); }
    catch { return resolve(null); }
    children.add(child);
    job.child = child;
    let hardTimer = null;
    const timer = setTimeout(() => {
      killChildTree(child, 'SIGKILL');
      hardTimer = setTimeout(() => finish(null), 1500);
    }, timeoutMs);
    const cancelExitWatch = watchChildExit(child, code => {
      if (job.token.cancelled) return finish({ cancelled: true });
      finish(code === 0 ? result : null);
    });
    const parseLine = line => {
      if (!line.trim()) return;
      try {
        const obj = JSON.parse(line);
        if (obj.type === 'progress') sendProgress({ jobId: job.id, kind: job.kind, ...obj });
        else if (obj.type === 'result') result = obj;
      } catch {}
    };
    child.stdout.on('data', d => {
      buffer += dec.push(d);
      if (buffer.length > 16_000_000) { // no newline in 16 MB: not our protocol
        killChildTree(child, 'SIGKILL');
        return finish(null);
      }
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        parseLine(line);
      }
    });
    child.stderr.on('data', () => {});
    child.on('error', () => finish(null));
    child.on('close', code => {
      // 'close' fires after stdio is drained: flush the decoder and parse
      // a final line that arrived without its trailing newline instead of
      // silently dropping the result.
      buffer += dec.end();
      if (buffer.trim()) parseLine(buffer);
      buffer = '';
      if (job.token.cancelled) return finish({ cancelled: true });
      finish(code === 0 ? result : null);
    });
    function finish(value) {
      if (done) return; done = true;
      clearTimeout(timer); if (hardTimer) clearTimeout(hardTimer);
      cancelExitWatch(); children.delete(child);
      resolve(value);
    }
  });
}


/* ---- Insights state: usage history + alert settings, persisted in the
   app's userData folder. Writes are atomic (temp file + rename) and
   serialized; a corrupt file is quarantined, never silently overwritten. */
let insightsState = null;
let insightsWriteChain = Promise.resolve();
function insightsPath() { return path.join(app.getPath('userData'), 'insights.json'); }
async function loadInsights() {
  if (insightsState) return insightsState;
  let raw = null;
  try { raw = await fsp.readFile(insightsPath(), 'utf8'); } catch {}
  if (raw == null) {
    insightsState = { settings: core.sanitizeAlertSettings(), history: {}, alertLevels: {} };
    return insightsState;
  }
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('bad shape');
    insightsState = { settings: core.sanitizeAlertSettings(data.settings),
      history: core.sanitizeHistory(data.history),
      alertLevels: data.alertLevels && typeof data.alertLevels === 'object' ? data.alertLevels : {} };
  } catch {
    const quarantine = insightsPath() + '.corrupt-' + Date.now();
    await fsp.rename(insightsPath(), quarantine).catch(() => {});
    insightsState = { settings: core.sanitizeAlertSettings(), history: {}, alertLevels: {} };
  }
  return insightsState;
}
function saveInsights() {
  const snapshot = JSON.stringify({ version: 1, ...insightsState });
  insightsWriteChain = insightsWriteChain.then(async () => {
    const file = insightsPath();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + crypto.randomBytes(6).toString('hex');
    await fsp.writeFile(tmp, snapshot, { mode: 0o600 });
    await fsp.rename(tmp, file);
  }).catch(() => {});
  return insightsWriteChain;
}
// Record a usage snapshot, evaluate low-space alerts, and notify only on
// escalation (warning -> critical, or newly crossing) so alerts never spam.
async function recordUsage(fsList) {
  const state = await loadInsights();
  const { history, changed } = core.appendUsageSnapshot(state.history, fsList);
  state.history = history;
  const alerts = core.evaluateAlerts(fsList, state.settings);
  const { levels, notify } = core.alertTransitions(state.alertLevels, alerts);
  const levelsChanged = JSON.stringify(levels) !== JSON.stringify(state.alertLevels);
  state.alertLevels = levels;
  if (changed || levelsChanged) await saveInsights();
  if (state.settings.enabled && notify.length && Notification.isSupported()) {
    for (const a of notify.slice(0, 3)) {
      try {
        const n = new Notification({
          title: a.level === 'critical' ? 'DiskForge: storage critical' : 'DiskForge: low storage',
          body: `${a.mount}: ${a.reason}. ${core.formatBytes(a.avail)} free.`,
        });
        n.on('click', () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } });
        n.show();
      } catch {}
    }
  }
  return { alerts, settings: state.settings, history: state.history };
}
async function insights() {
  const fsList = await filesystems();
  const { alerts, settings, history } = await recordUsage(fsList);
  const trends = Object.entries(history).map(([mount, e]) => ({
    mount, filesystem: e.filesystem, fstype: e.fstype,
    points: e.points.slice(-180), projection: core.trendProjection(e.points),
  })).sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : a.mount.localeCompare(b.mount)));
  return { filesystems: fsList, alerts, settings, trends, generatedAt: Date.now(),
    finders: lastFinderSummary };
}
async function saveAlertSettings(input) {
  const state = await loadInsights();
  state.settings = core.sanitizeAlertSettings(input);
  await saveInsights();
  return insights();
}
async function exportReport(format) {
  if (!['csv', 'json'].includes(format)) throw new Error('Choose CSV or JSON.');
  const fsList = await filesystems();
  const { history, settings } = await recordUsage(fsList);
  const report = core.buildReport({ generatedAt: Date.now(),
    version: app.getVersion(), filesystems: fsList, history, settings,
    finders: lastFinderSummary });
  const stamp = new Date().toISOString().slice(0, 10);
  const r = await dialog.showSaveDialog(win, {
    title: 'Save DiskForge storage report',
    defaultPath: path.join(HOME, `diskforge-report-${stamp}.${format}`),
    filters: [{ name: format.toUpperCase(), extensions: [format] }],
  });
  if (r.canceled || !r.filePath) return { cancelled: true };
  let target = r.filePath;
  if (!target.toLowerCase().endsWith('.' + format)) target += '.' + format;
  const body = format === 'csv' ? core.reportToCsv(report) : JSON.stringify(report, null, 2) + '\n';
  const tmp = path.join(path.dirname(target),
    '.diskforge-report-' + crypto.randomBytes(6).toString('hex') + '.tmp');
  try {
    await fsp.writeFile(tmp, body, { mode: 0o600 });
    await fsp.rename(tmp, target);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw new Error('Could not save the report there: ' + String(e.message || e));
  }
  return { ok: true, path: target, bytes: Buffer.byteLength(body) };
}
function printReport() {
  return new Promise(resolve => {
    if (!win || win.isDestroyed()) return resolve({ ok: false, error: 'Window is not available.' });
    win.webContents.print({ printBackground: false }, (success, failureReason) => {
      resolve(success ? { ok: true }
        : { ok: false, error: failureReason === 'cancelled' ? '' : String(failureReason || 'Printing failed.') ,
            cancelled: failureReason === 'cancelled' });
    });
  });
}
async function trashFinderItems(paths) {
  return withDiskClaim('trash-finders', async () => {
    if (!Array.isArray(paths) || !paths.length) throw new Error('Select at least one item first.');
    if (paths.length > 500) throw new Error('Too many items at once (over 500). Move them in batches.');
    const known = [];
    const results = [];
    for (const p of paths) {
      const item = typeof p === 'string' ? lastFinderItems.get(p) : null;
      if (!item) results.push({ path: String(p || ''), ok: false,
        error: 'Only items from the latest finder scan can be moved here. Scan again.' });
      else known.push(item);
    }
    let freed = 0;
    const deduped = core.dedupeFinderSelection(known);
    const movedPaths = new Set();
    for (const item of deduped) {
      const check = await scan.verifyFinderItem(item, lastFinderRoot);
      if (!check.ok) { results.push({ path: item.path, ok: false, error: check.error }); continue; }
      try {
        await shell.trashItem(check.path);
        freed += item.bytes || 0;
        lastFinderItems.delete(item.path);
        movedPaths.add(item.path);
        results.push({ path: item.path, ok: true });
      } catch (e) {
        results.push({ path: item.path, ok: false, error: String(e.message || e) });
      }
    }
    // Descendants covered by a moved ancestor went with it: report them
    // moved and drop them from the authorized set instead of leaving
    // stale rows that can only fail later.
    for (const item of known) {
      if (deduped.some(d => d.path === item.path)) continue;
      const ancestorMoved = [...movedPaths].some(a => item.path.startsWith(a + path.sep));
      if (ancestorMoved) {
        lastFinderItems.delete(item.path);
        results.push({ path: item.path, ok: true, covered: true });
      } else {
        results.push({ path: item.path, ok: false,
          error: 'Covered by a selected folder that was not moved. Scan again.' });
      }
    }
    return { freed, results, moved: results.filter(r => r.ok).length };
  });
}

async function filesystems() {
  // Probe each mount separately with a short timeout: one hung NFS/CIFS
  // mount must not stall or sink the whole listing (a single global df
  // blocks on statfs of the dead mount until killed, losing everything).
  // A mount that does not answer in time is omitted, the rest are shown.
  let mountInfo = {};
  try { mountInfo = core.parseMountInfo(await fsp.readFile('/proc/self/mountinfo', 'utf8')); }
  catch { /* fall through to the global listing below */ }
  const mounts = Object.values(mountInfo)
    .filter(m => core.isListableMount(m.mount, m.fstype)).slice(0, 256);
  if (!mounts.length) {
    const [df, dfi] = await Promise.all([
      run('df', ['-l', '-P', '-B1', '-T'], 15000),
      run('df', ['-l', '-Pi'], 15000),
    ]);
    if (df.code !== 0) throw new Error('Filesystem listing is not available on this system.');
    return core.annotateReadOnly(
      core.mergeInodes(core.parseDf(df.out), core.parseDfInodes(dfi.out)), mountInfo);
  }
  const rows = [], inodeMap = {};
  let next = 0;
  async function worker() {
    while (next < mounts.length) {
      const m = mounts[next++];
      const [df, dfi] = await Promise.all([
        run('df', ['-P', '-B1', '-T', '--', m.mount], 3000),
        run('df', ['-Pi', '--', m.mount], 3000),
      ]);
      if (df.code === 0) rows.push(...core.parseDf(df.out));
      if (dfi.code === 0) Object.assign(inodeMap, core.parseDfInodes(dfi.out));
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, mounts.length) }, worker));
  if (!rows.length) throw new Error('Filesystem listing is not available on this system.');
  // Re-run the shared de-duplication/sort over the per-mount rows.
  const seen = new Set();
  const deduped = rows.filter(r => {
    const k = r.mount + '\0' + r.filesystem;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : b.total - a.total));
  return core.annotateReadOnly(core.mergeInodes(deduped, inodeMap), mountInfo);
}
async function devices() {
  const r = await run('lsblk', ['-J', '-b', '-o',
    'NAME,PATH,SIZE,TYPE,FSTYPE,MOUNTPOINT,MODEL,ROTA,TRAN,LABEL,RM,HOTPLUG'], 15000);
  lastDevices = r.code === 0 ? core.flattenLsblk(r.out) : [];
  const udisks = findTool(['/usr/bin/udisksctl', '/bin/udisksctl']);
  return { devices: lastDevices, mountToolAvailable: !!udisks,
    error: r.code === 0 ? '' : 'Block device listing is not available on this system.' };
}
async function smart() {
  if (smartBusy) throw new Error('SMART is already being read. Wait for it to finish.');
  smartBusy = true;
  try { return await smartClaimed(); }
  finally { smartBusy = false; }
}
async function smartClaimed() {
  const tool = findTool(['/usr/sbin/smartctl', '/usr/bin/smartctl', '/sbin/smartctl']);
  if (!tool) {
    return { available: false, drives: [],
      reason: 'SMART health tool (smartctl) is not installed on this system, so drive health cannot be read. No values are estimated.' };
  }
  await devices(); // never act on a stale device list (paths get reused)
  const allDisks = lastDevices.filter(d => d.type === 'disk' && d.path);
  const disks = allDisks.slice(0, 8);
  const drives = [];
  for (const d of disks) {
    const r = await run(tool, ['-j', '-H', '-A', d.path], 30000);
    const parsed = core.parseSmart(r.out);
    drives.push({ path: d.path, model: d.model || (parsed && parsed.model) || '',
      ...(parsed || { available: false, messages: [] }),
      note: parsed && parsed.available ? '' :
        'No SMART data returned. Reading SMART usually needs administrator rights; DiskForge does not elevate silently.' });
  }
  return { available: true, drives, reason: '', totalDisks: allDisks.length,
    truncated: allDisks.length > disks.length };
}

async function dirSizes(paths) {
  const rows = [];
  for (let i = 0; i < paths.length; i += 256) {
    const chunk = paths.slice(i, i + 256);
    let chunkRows = null;
    const bin = scannerPath();
    if (bin) {
      const r = await run(bin, ['sizes', ...chunk], 180000);
      if (r.code === 0) {
        const parsed = r.out.trim().split('\n').filter(Boolean)
          .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        if (parsed.length === chunk.length) chunkRows = parsed;
      }
    }
    if (!chunkRows) {
      chunkRows = [];
      for (const p of chunk) chunkRows.push(await scan.dirSize(p));
    }
    rows.push(...chunkRows);
  }
  return rows;
}

// Children of an allowlisted cleanup root, or [] when the root itself is a
// symlink or resolves outside the real allowlist (for example ~/.cache
// replaced by a link to /etc): the preview must never list, size, or offer
// items the executor would refuse -- or worse, items outside the allowlist.
async function cleanRootChildren(dir) {
  try {
    const st = await fsp.lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    const realHome = await fsp.realpath(HOME);
    const realDir = await fsp.realpath(dir);
    if (!core.cleanRoots(realHome).includes(realDir)) return [];
    const children = (await fsp.readdir(dir, { withFileTypes: true }))
      .filter(e => !e.isSymbolicLink()).map(e => path.join(dir, e.name));
    // Never list/offer an item that is or contains a nested/bind mount:
    // sizing it would count another filesystem and removing it would
    // delete that filesystem's contents.
    const safe = [];
    for (const child of children)
      if (!(await scan.hasForeignMount(child))) safe.push(child);
    return safe;
  } catch { return []; }
}

async function trashInfo() {
  const filesDir = path.join(HOME, '.local/share/Trash/files');
  const infoDir = path.join(HOME, '.local/share/Trash/info');
  let items = [];
  for (const dir of [filesDir, infoDir]) {
    const names = await cleanRootChildren(dir);
    items.push(...(await dirSizes(names)).map(r => ({
      id: r.path, label: path.basename(r.path), path: r.path,
      bytes: r.bytes, files: r.files, kind: 'path',
      group: dir === filesDir ? 'trash' : 'trash-info',
    })));
  }
  items = core.sortBySizeDesc(items);
  return { items, bytes: items.reduce((a, i) => a + i.bytes, 0),
    count: items.filter(i => i.group === 'trash').length };
}

async function cleanupScan() {
  if (cleanupScanBusy) throw new Error('A cleanup scan is already running. Wait for it to finish.');
  cleanupScanBusy = true;
  try { return await cleanupScanClaimed(); }
  finally { cleanupScanBusy = false; }
}
async function cleanupScanClaimed() {
  const cacheDir = path.join(HOME, '.cache');
  const names = await cleanRootChildren(cacheDir);
  const cacheItems = core.sortBySizeDesc(await dirSizes(names))
    .filter(r => r.bytes > 0)
    .map(r => ({ id: r.path, label: path.basename(r.path), path: r.path,
      bytes: r.bytes, files: r.files, kind: 'path' }));
  const thumbnails = cacheItems.filter(i => /thumbnail/i.test(i.label));
  const cache = cacheItems.filter(i => !/thumbnail/i.test(i.label));
  const trash = await trashInfo();
  const categories = [
    { id: 'cache', title: 'Application cache',
      description: 'Per-application cache folders in your home. Applications rebuild these as needed. This is a dry-run preview: nothing is removed until you select items and confirm the exact list.',
      items: cache },
    { id: 'thumbnails', title: 'Thumbnail cache',
      description: 'Preview images for files and photos. They are regenerated on demand.',
      items: thumbnails },
    { id: 'trash', title: 'Trash',
      description: 'Files already in the trash, including their metadata records. Emptying is permanent.',
      items: trash.items },
  ];
  for (const c of categories) {
    c.bytes = c.items.reduce((a, i) => a + i.bytes, 0);
    c.totalItems = c.items.length;
    // Bound the IPC payload; largest first, repeat after cleaning.
    if (c.items.length > 5000) c.items = c.items.slice(0, 5000);
  }
  return { categories, trashBytes: trash.bytes, trashCount: trash.count,
    totalBytes: categories.reduce((a, c) => a + c.bytes, 0) };
}

function makePlan(items) {
  const now = Date.now();
  for (const [id, plan] of plans) if (plan.expires < now) plans.delete(id);
  while (plans.size >= 20) plans.delete(plans.keys().next().value);
  const id = crypto.randomBytes(16).toString('hex');
  plans.set(id, { items, expires: now + 5 * 60 * 1000 });
  return id;
}
/* Mutating operations share the scan job claim: cleanup, mount and
   trash-duplicate must not run during a scan/benchmark or each other.
   Claimed before the plan is consumed so a refused plan can be retried. */
async function withDiskClaim(kind, fn) {
  if (activeJob) throw new Error('Another disk job is already running. Cancel it or wait for it to finish, then try again.');
  const claim = { id: ++jobSeq, kind, token: { cancelled: false }, child: null };
  activeJob = claim;
  try { return await fn(); }
  finally { if (activeJob === claim) activeJob = null; }
}
async function executePlan(planId) { return withDiskClaim('cleanup', () => executePlanClaimed(planId)); }
async function executePlanClaimed(planId) {
  const plan = plans.get(planId);
  plans.delete(planId);
  if (!plan || plan.expires < Date.now()) throw new Error('This cleanup plan expired. Scan again.');
  let freed = 0;
  const results = [];
  for (const item of plan.items) {
    try {
      if (!core.isSafeCleanTarget(HOME, item.path)) throw new Error('Blocked unsafe path');
      const st = await fsp.lstat(item.path);
      if (st.isSymbolicLink()) throw new Error('Refused symbolic link');
      // The item confirmed in the plan is pinned by device+inode: a path
      // swapped for different content after confirmation is refused.
      if (item.dev != null && (st.dev !== item.dev || st.ino !== item.ino)) {
        throw new Error('Item changed since the plan was confirmed. Scan again.');
      }
      // Lexical checks cannot see symlinked intermediate directories
      // (for example ~/.cache -> /etc). Resolve and re-check the real
      // path against the real home before removing anything.
      const realHome = await fsp.realpath(HOME);
      const realTarget = await fsp.realpath(item.path);
      if (!core.isSafeCleanTarget(realHome, realTarget))
        throw new Error('Blocked unsafe path');
      // The confirmed item is pinned by real path too: an intermediate
      // symlink swapped after confirmation must not redirect removal to
      // a different (even allowlisted) item than the one confirmed.
      if (item.realPath && realTarget !== item.realPath)
        throw new Error('Item changed since the plan was confirmed. Scan again.');
      // A mount point inside the allowlist is another filesystem; removing
      // it would delete that filesystem's contents, not cache.
      const rootReal = core.cleanRoots(realHome)
        .find(r => realTarget.startsWith(r + path.sep));
      if (rootReal) {
        const rootStat = await fsp.lstat(rootReal).catch(() => null);
        const targetStat = await fsp.lstat(realTarget).catch(() => null);
        if (rootStat && targetStat && targetStat.isDirectory() &&
            targetStat.dev !== rootStat.dev)
          throw new Error('Refused mounted filesystem inside the cleanup area.');
      }
      if (await scan.hasForeignMount(realTarget))
        throw new Error('Refused mounted filesystem inside the cleanup area.');
      await fsp.rm(realTarget, { recursive: true, force: false });
      freed += item.bytes || 0;
      results.push({ label: item.label, ok: true });
    } catch (e) {
      results.push({ label: item.label, ok: false, error: String(e.message || e) });
    }
  }
  return { freed, results };
}

async function resolveScanRoot(mode) {
  if (mode === 'pick') {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose a folder to analyze', properties: ['openDirectory'],
      defaultPath: HOME,
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths[0];
  }
  if (mode === 'downloads') return path.join(HOME, 'Downloads');
  if (mode === 'documents') return path.join(HOME, 'Documents');
  return HOME;
}

async function startJob(kind, mode, extra = {}) {
  // Claim synchronously BEFORE any await (folder dialog, lstat, realpath):
  // checking first and assigning after an await let two concurrent calls
  // both pass the guard and run scans at once.
  if (activeJob) throw new Error('Another scan is already running. Cancel it first.');
  const claim = { id: ++jobSeq, kind, token: { cancelled: false }, child: null, claiming: true };
  activeJob = claim;
  try { return await startJobClaimed(kind, mode, extra, claim); }
  finally { if (activeJob === claim) activeJob = null; }
}
async function startJobClaimed(kind, mode, extra, claim) {
  const pickedRoot = await resolveScanRoot(mode);
  if (!pickedRoot) return { cancelledPick: true };
  if (!core.isSafeScanRoot(pickedRoot)) throw new Error('That location cannot be scanned.');
  const st = await fsp.lstat(pickedRoot).catch(() => null);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) {
    throw new Error('The chosen folder does not exist or is not a readable directory.');
  }
  // A symlinked intermediate directory could still lead into /proc, /sys
  // or /dev; scan the resolved real path after re-checking it.
  const root = await fsp.realpath(pickedRoot);
  if (!core.isSafeScanRoot(root)) throw new Error('That location cannot be scanned.');
  const job = claim; job.claiming = false;
  try {
    let result = null;
    if (kind === 'analyze') {
      result = await runScanner(['analyze', root, '300000'], job);
      if (!result) {
        result = await scan.analyze(root, { token: job.token,
          onProgress: p => sendProgress({ jobId: job.id, kind, type: 'progress', ...p }) });
      }
    } else if (kind === 'finders') {
      lastFinderItems = new Map(); lastFinderRoot = root; lastFinderSummary = null;
      const minAgeDays = [0, 30, 90, 180, 365].includes(extra.minAgeDays) ? extra.minAgeDays : 90;
      result = await scan.finders(root, { minAgeDays, token: job.token,
        onProgress: p => sendProgress({ jobId: job.id, kind, type: 'progress', ...p }) });
      if (result && !result.cancelled) {
        lastFinderItems = new Map();
        for (const item of [...result.emptyDirs, ...result.brokenLinks, ...result.oldFiles])
          lastFinderItems.set(item.path, item);
        lastFinderSummary = { root, minAgeDays, scannedAt: new Date().toISOString(),
          emptyDirCount: result.emptyDirCount, brokenLinkCount: result.brokenLinkCount,
          oldFileCount: result.oldFileCount, oldFileBytes: result.oldFileBytes,
          truncated: result.truncated, errors: result.errors };
      }
    } else if (kind === 'dupes') {
      lastDupePaths = new Map(); // only the latest scan may authorize trashing
      const minSize = [1024, 102400, 1048576].includes(extra.minSize) ? extra.minSize : 1024;
      result = await runScanner(['dupes', root, String(minSize), '200000'], job);
      if (!result) {
        result = await scan.findDuplicates(root, { minSize, token: job.token,
          onProgress: p => sendProgress({ jobId: job.id, kind, type: 'progress', ...p }) });
      }
      if (result && !result.cancelled && Array.isArray(result.groups)) {
        lastDupePaths = new Map();
        for (const g of result.groups) {
          for (const p of g.paths) {
            lastDupePaths.set(p, { size: g.size, hash: g.hash,
              siblings: g.paths.filter(other => other !== p) });
          }
        }
      }
    }
    return { jobId: job.id, root, ...(result || { cancelled: true }) };
  } finally { /* claim released by startJob wrapper */ }
}

async function mountAction(devicePath, action) { return withDiskClaim('mount', () => mountActionClaimed(devicePath, action)); }
async function mountActionClaimed(devicePath, action) {
  if (!core.validateDevicePath(devicePath)) throw new Error('Invalid device');
  await devices(); // device paths are reused; never act on a stale list
  if (!['mount', 'unmount'].includes(action)) throw new Error('Invalid action');
  const dev = lastDevices.find(d => d.path === devicePath);
  if (!dev) throw new Error('Device not in the current list. Refresh first.');
  if (!core.isRemovableMedia(dev)) {
    throw new Error('Only removable or user-mounted media can be mounted or unmounted here. System disks are never touched.');
  }
  const tool = findTool(['/usr/bin/udisksctl', '/bin/udisksctl']);
  if (!tool) throw new Error('The udisksctl tool is not installed, so mounting is unavailable on this system.');
  const r = await run(tool, [action, '-b', devicePath], 60000);
  if (r.code !== 0) {
    throw new Error((r.err || r.out || '').trim().split('\n').slice(-2).join(' ') ||
      `Could not ${action} ${devicePath}`);
  }
  return { ok: true, message: (r.out || '').trim().slice(0, 300) };
}

async function benchmark() {
  if (activeJob) throw new Error('Another job is already running. Cancel it first.');
  const claim = { id: ++jobSeq, kind: 'benchmark', token: { cancelled: false }, child: null, claiming: true };
  activeJob = claim;
  try { return await benchmarkClaimed(claim); }
  finally { if (activeJob === claim) activeJob = null; }
}
async function benchmarkClaimed(claim) {
  const mb = Math.min(512, Math.max(16, Number(process.env.DISKFORGE_BENCH_MB) || 128));
  const bytes = mb * 1024 * 1024;
  try {
    const stats = await fsp.statfs(HOME);
    if (stats.bavail * stats.bsize < bytes * 4) {
      throw new Error('Not enough free space for a safe benchmark file.');
    }
  } catch (e) { if (/Not enough/.test(e.message)) throw e; }
  const job = claim; job.claiming = false;
  const file = path.join(HOME, `.diskforge-bench-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let handle = null;
  try {
    const chunk = crypto.randomBytes(1024 * 1024);
    handle = await fsp.open(file, 'wx');
    const w0 = process.hrtime.bigint();
    for (let written = 0; written < bytes; written += chunk.length) {
      if (job.token.cancelled) throw new Error('cancelled');
      // FileHandle.write may write fewer bytes than requested; loop until
      // the whole chunk is on disk or the measured file is not `bytes` long.
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
        if (!bytesWritten) throw new Error('Benchmark write made no progress.');
        offset += bytesWritten;
      }
      if (written % (16 * 1024 * 1024) === 0) {
        sendProgress({ jobId: job.id, kind: 'benchmark', type: 'progress',
          phase: 'write', files: written / (1024 * 1024), total: mb });
      }
    }
    await handle.sync();
    await handle.close(); handle = null;
    const writeMs = Number(process.hrtime.bigint() - w0) / 1e6;
    handle = await fsp.open(file, 'r');
    const buf = Buffer.alloc(1024 * 1024);
    let read = 0;
    const r0 = process.hrtime.bigint();
    while (read < bytes) {
      if (job.token.cancelled) throw new Error('cancelled');
      const { bytesRead } = await handle.read(buf, 0, buf.length, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (read !== bytes) throw new Error('Benchmark read-back was incomplete; no result is reported.');
    const readMs = Number(process.hrtime.bigint() - r0) / 1e6;
    await handle.close(); handle = null;
    return { jobId: job.id, ...core.benchmarkStats(bytes, writeMs, readMs),
      note: 'Sequential test on a temporary file in your home folder, deleted afterwards. ' +
        'Read speed includes the operating system page cache, so treat both numbers as indicative, not as a laboratory result.' };
  } catch (e) {
    if (job.token.cancelled) return { jobId: job.id, cancelled: true };
    throw e;
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fsp.rm(file, { force: true }).catch(() => {});
  }
}

// A hard-killed benchmark can leave its temp file in home. Sweep stale
// ones (regular files only, older than an hour) at startup.
async function sweepStaleBenchFiles() {
  try {
    for (const name of await fsp.readdir(HOME)) {
      if (!/^\.diskforge-bench-[0-9a-f]{12}\.tmp$/.test(name)) continue;
      const p = path.join(HOME, name);
      const st = await fsp.lstat(p).catch(() => null);
      if (st && st.isFile() && !st.isSymbolicLink() &&
          Date.now() - st.mtimeMs > 3600 * 1000) {
        await fsp.rm(p, { force: true }).catch(() => {});
      }
    }
  } catch {}
}

async function overview() {
  const [fsList, dev, trash] = await Promise.all([filesystems(), devices(), trashInfo()]);
  const { alerts } = await recordUsage(fsList);
  const root = fsList.find(f => f.mount === '/') || fsList[0] || null;
  const home = fsList
    .filter(f => f.mount === '/' || HOME === f.mount || HOME.startsWith(f.mount + '/'))
    .sort((a, b) => b.mount.length - a.mount.length)[0] || root;
  return { home: HOME, filesystems: fsList, root, homeFs: home,
    deviceCount: dev.devices.filter(d => d.type === 'disk').length,
    partitionCount: dev.devices.filter(d => d.type === 'part').length,
    mountToolAvailable: dev.mountToolAvailable,
    trashBytes: trash.bytes, trashCount: trash.count, alerts,
    scanner: scannerPath() ? 'Rust scanner' : 'Node fallback' };
}

function guard(event) {
  // Only the main frame of our own window, showing our own index page.
  // A bare file:// prefix would also accept any other local file or frame.
  const frame = event.senderFrame;
  if (!win || event.sender !== win.webContents || !frame ||
      frame !== event.sender.mainFrame) throw new Error('Blocked sender');
  let url;
  try { url = new URL(frame.url); } catch { throw new Error('Blocked sender'); }
  if (url.protocol !== 'file:' ||
      decodeURIComponent(url.pathname) !== path.join(__dirname, 'index.html')) {
    throw new Error('Blocked sender');
  }
}
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, payload) => { guard(event); return fn(payload || {}); });
}
handle('df:overview', () => overview());
handle('df:filesystems', () => filesystems());
handle('df:devices', () => devices());
handle('df:smart', () => smart());
handle('df:analyze', ({ mode }) => startJob('analyze',
  ['home', 'pick', 'downloads', 'documents'].includes(mode) ? mode : 'home'));
handle('df:dupes', ({ mode, minSize }) => startJob('dupes',
  ['home', 'pick', 'downloads', 'documents'].includes(mode) ? mode : 'home',
  { minSize: Number(minSize) }));
handle('df:cancel', () => {
  if (!activeJob) return { ok: false };
  activeJob.token.cancelled = true;
  if (activeJob.child) killChildTree(activeJob.child, 'SIGTERM');
  return { ok: true };
});
handle('df:cleanup-scan', () => cleanupScan());
handle('df:cleanup-plan', async ({ items }) => {
  if (!Array.isArray(items) || !items.length) throw new Error('Select at least one item');
  if (items.length > 20000) {
    throw new Error('Too many items in one cleanup plan (over 20000). Remove them in batches.');
  }
  const clean = core.dedupeCleanItems(items.map(i => ({
    label: i && i.label, path: String((i && i.path) || ''), bytes: 0,
  })));
  if (!clean.length) throw new Error('Select at least one item');
  for (const i of clean) {
    if (!core.isSafeCleanTarget(HOME, i.path)) throw new Error('Blocked unsafe path: ' + i.label);
  }
  // Sizes and identity come from disk, never from the renderer: a stale or
  // spoofed byte count must not inflate the confirmed/freed totals.
  // Real-path check at plan time too: a symlinked intermediate directory
  // must not let the preview size/list (or the confirmation describe) an
  // item outside the allowlist that execution would then refuse.
  const realHome = await fsp.realpath(HOME);
  for (const i of clean) {
    i.label = path.basename(i.path); // label is display only; never spoofable
    i.realPath = await fsp.realpath(i.path).catch(() => null);
    if (!i.realPath || !core.isSafeCleanTarget(realHome, i.realPath))
      throw new Error('Blocked unsafe path: ' + i.label);
  }
  for (const i of clean) {
    if (await scan.hasForeignMount(i.realPath))
      throw new Error('Refused mounted filesystem inside the cleanup area: ' + i.label);
  }
  const sizes = await dirSizes(clean.map(i => i.path));
  for (let idx = 0; idx < clean.length; idx++) {
    clean[idx].bytes = sizes[idx] ? sizes[idx].bytes || 0 : 0;
    const st = await fsp.lstat(clean[idx].path).catch(() => null);
    if (!st || st.isSymbolicLink()) throw new Error('Blocked unsafe path: ' + clean[idx].label);
    clean[idx].dev = st.dev;
    clean[idx].ino = st.ino;
  }
  return { planId: makePlan(clean), bytes: clean.reduce((a, i) => a + i.bytes, 0),
    count: clean.length, items: clean };
});
handle('df:cleanup-execute', ({ planId }) => backLawTrack(() => executePlan(String(planId))));
handle('df:mount-action', ({ devicePath, action }) =>
  backLawTrack(() => mountAction(String(devicePath), String(action))));
handle('df:benchmark', () => benchmark());
handle('df:insights', () => insights());
handle('df:alert-settings', ({ settings }) => saveAlertSettings(settings));
handle('df:export-report', ({ format }) => exportReport(String(format || '')));
handle('df:print-report', () => printReport());
handle('df:finders', ({ mode, minAgeDays }) => startJob('finders',
  ['home', 'pick', 'downloads', 'documents'].includes(mode) ? mode : 'home',
  { minAgeDays: Number(minAgeDays) }));
handle('df:trash-finders', ({ paths }) => backLawTrack(() => trashFinderItems(paths)));
handle('df:reveal', async ({ target }) => {
  const p = String(target || '');
  if (!path.isAbsolute(p) || p.includes('\0') || !core.isSafeScanRoot(p)) {
    throw new Error('Invalid path');
  }
  const real = await fsp.realpath(p).catch(() => null);
  if (!real || !core.isSafeScanRoot(real)) throw new Error('Invalid path');
  const st = await fsp.lstat(real).catch(() => null);
  if (!st) throw new Error('That item no longer exists.');
  if (st.isDirectory()) {
    const err = await shell.openPath(real);
    if (err) throw new Error('Could not open that folder: ' + err);
  } else shell.showItemInFolder(real);
  return { ok: true };
});
handle('df:trash-duplicate', ({ target }) => withDiskClaim('trash-duplicate', async () => {
  const p = String(target || '');
  const known = lastDupePaths.get(p);
  if (!known) {
    throw new Error('Only files from the latest duplicate scan can be moved to trash here.');
  }
  const st = await fsp.lstat(p).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile()) throw new Error('Refused: not a regular file.');
  const real = await fsp.realpath(p).catch(() => null);
  if (!real || !core.isSafeScanRoot(real)) throw new Error('Refused: not a regular file.');
  // Path alone is not identity: the file may have been replaced since the
  // scan, and every other copy may be gone. Re-verify size and SHA-256 of
  // this file, and that a distinct sibling copy still exists, before
  // trashing what might now be the only copy of different content.
  if (st.size !== known.size || await scan.hashFile(real) !== known.hash) {
    throw new Error('This file changed since the duplicate scan. Scan again.');
  }
  let siblingOk = false;
  for (const sibling of known.siblings) {
    const sst = await fsp.lstat(sibling).catch(() => null);
    if (!sst || sst.isSymbolicLink() || !sst.isFile() || sst.size !== known.size) continue;
    if (sst.dev === st.dev && sst.ino === st.ino) continue; // hard link, not a copy
    const sreal = await fsp.realpath(sibling).catch(() => null);
    if (sreal && await scan.hashFile(sreal).catch(() => '') === known.hash) {
      siblingOk = true;
      break;
    }
  }
  if (!siblingOk) {
    throw new Error('No other identical copy still exists, so this file was not moved. Scan again.');
  }
  const stAfter = await fsp.lstat(real).catch(() => null);
  if (!stAfter || stAfter.dev !== st.dev || stAfter.ino !== st.ino ||
      stAfter.size !== known.size)
    throw new Error('This file changed since the duplicate scan. Scan again.');
  await shell.trashItem(real);
  lastDupePaths.delete(p);
  return { ok: true };
}));
handle('df:open-home', async () => {
  const err = await shell.openPath(HOME);
  if (err) throw new Error('Could not open your home folder: ' + err);
  return { ok: true };
});

/* Back law (2026-12-17): closing the window asks Stay / Exit first,
   with stronger wording while work is running; a confirmed exit runs
   cleanup and waits for it, leaving no zombie processes. */
let backLawBusy = 0;
function backLawTrack(fn) {
  backLawBusy++;
  return Promise.resolve().then(fn).finally(() => { backLawBusy--; });
}
const backLaw = installBackLaw({
  app, dialog, ipcMain, appName: 'DiskForge', senderGuard: guard,
  runningDetail: 'A disk job (scan, duplicates, cleanup, mount, or benchmark) is running.',
  getRunning: () => !!activeJob || backLawBusy > 0,
  cleanup: async () => {
    if (activeJob) {
          activeJob.token.cancelled = true;
          if (activeJob.child) killChildTree(activeJob.child, 'SIGTERM');
        }
        await waitUntil(() => !activeJob, 10000);
        await waitUntil(() => backLawBusy === 0, 15000);
        await killChildrenAndWait(children);
  },
});
function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 800, minWidth: 860, minHeight: 560,
    backgroundColor: '#0a0a0c', title: 'DiskForge',
    icon: path.join(__dirname, 'icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (['https://github.com/ARJ-CODEX', 'https://github.com/ARJ-CODEX/', 'https://arj-apps.pages.dev', 'https://arj-apps.pages.dev/', 'https://arj-donate.pages.dev', 'https://arj-donate.pages.dev/'].includes(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', e => e.preventDefault());
  backLaw.guard(win);
  win.loadFile(path.join(__dirname, 'index.html'));
  if (process.argv.includes('--smoke')) runSmoke().catch(e => {
    console.error('SMOKE-FAIL ' + e.message); app.quit();
  });
}

async function runSmoke() {
  await new Promise(r => win.webContents.once('did-finish-load', r));
  const js = code => win.webContents.executeJavaScript(code);
  const waitFor = async (expr, timeout = 60000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await js(`!!(${expr})`)) return true;
      await sleep(350);
    }
    return false;
  };
  const shotDir = app.isPackaged ? os.tmpdir() : path.join(__dirname, 'docs');
  await waitFor(`document.querySelector('#rootUsage')`, 30000);
  await sleep(800);
  await fsp.writeFile(path.join(shotDir, 'screenshot.png'),
    (await win.webContents.capturePage()).toPNG()).catch(() => {});
  const probe = await js(`({title:document.title,
    root:document.querySelector('#rootUsage')?.textContent,
    overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth,
    views:document.querySelectorAll('.nav-item').length})`);
  console.log('SMOKE ' + JSON.stringify(probe));
  if (process.env.DF_SIMULATE === '1') {
    const results = {};
    const clickView = async view => {
      await js(`document.querySelector('[data-view="${view}"]').click()`);
      await sleep(500);
    };
    await clickView('filesystems');
    results.filesystemsLoaded = await waitFor(
      `document.body.textContent.includes('Inodes')`, 30000);
    results.fsRows = await js(`document.querySelectorAll('#content tbody tr').length`);
    await clickView('devices');
    results.devicesLoaded = await waitFor(
      `document.body.textContent.includes('Block devices')`, 30000);
    results.deviceRows = await js(`document.querySelectorAll('#content tbody tr').length`);
    results.smartHonest = await js(
      `document.body.textContent.includes('SMART')`);
    // Analyzer on seeded home.
    await clickView('analyzer');
    await js(`document.querySelector('#analyzeBtn').click()`);
    results.analyzeLoaded = await waitFor(
      `document.querySelector('#analyzeResult')`, 120000);
    results.analyzeText = await js(
      `document.querySelector('#analyzeSummary')?.textContent || ''`);
    results.treemapCells = await js(`document.querySelectorAll('.treemap-cell').length`);
    // Duplicates on seeded home.
    await clickView('duplicates');
    await js(`document.querySelector('#dupesBtn').click()`);
    results.dupesLoaded = await waitFor(`document.querySelector('#dupesResult')`, 120000);
    results.dupeGroups = await js(`document.querySelectorAll('.dupe-group').length`);
    results.dupesText = await js(
      `document.querySelector('#dupesSummary')?.textContent || ''`);
    // Cleanup: cancel first (seed must survive), then confirm (seed removed).
    await clickView('cleanup');
    results.cleanupLoaded = await waitFor(`document.querySelector('#cleanBtn')`, 60000);
    const selectSeed = `[...document.querySelectorAll('#content input[type=checkbox]')]
      .filter(cb => cb.closest('.item').textContent.includes('seedcache'))
      .forEach(cb => { if(!cb.checked) cb.click(); })`;
    await js(selectSeed);
    await js(`document.querySelector('#cleanBtn').click()`);
    results.confirmShown = await waitFor(`document.querySelector('#mOk')`, 10000);
    await js(`document.querySelector('#mCancel').click()`);
    await sleep(600);
    results.seedSurvivedCancel = fs.existsSync(path.join(HOME, '.cache', 'seedcache'));
    await js(selectSeed);
    await js(`document.querySelector('#cleanBtn').click()`);
    await waitFor(`document.querySelector('#mOk')`, 10000);
    await js(`document.querySelector('#mOk').click()`);
    await sleep(2500);
    results.seedRemoved = !fs.existsSync(path.join(HOME, '.cache', 'seedcache'));
    results.toast = await js(`document.querySelector('#toast').textContent`);
    // Benchmark (small via env in simulation).
    await clickView('benchmark');
    await js(`document.querySelector('#benchBtn').click()`);
    results.benchLoaded = await waitFor(`document.querySelector('#benchResult')`, 120000);
    results.benchText = await js(
      `document.querySelector('#benchResult')?.textContent || ''`);
    results.benchFileCleaned = !(await fsp.readdir(HOME))
      .some(n => n.startsWith('.diskforge-bench-'));
    await clickView('insights');
    results.insightsLoaded = await waitFor(`document.querySelector('#alertSettings')`, 30000);
    results.insightsText = await js(`document.querySelector('#insightsSummary')?.textContent || ''`);
    results.exportButtons = await js(
      `['exportCsvBtn','exportJsonBtn','printReportBtn'].every(id => document.getElementById(id))`);
    await js(`document.querySelector('#findersBtn').click()`);
    results.findersLoaded = await waitFor(`document.querySelector('#findersResult')`, 120000);
    results.findersText = await js(
      `document.querySelector('#findersSummary')?.textContent || ''`);
    results.finderRows = await js(
      `document.querySelectorAll('[data-finder-path]').length`);
    const selectBroken = `[...document.querySelectorAll('[data-finder-path]')]
      .filter(cb => cb.dataset.finderPath.endsWith('broken-link.bin'))
      .forEach(cb => { if(!cb.checked) cb.click(); })`;
    await js(selectBroken);
    await js(`document.querySelector('#trashFindersBtn').click()`);
    results.finderConfirmShown = await waitFor(`document.querySelector('#mOk')`, 10000);
    await js(`document.querySelector('#mCancel').click()`);
    await sleep(500);
    // lstat, not existsSync: existsSync follows the link and a broken
    // link always reports missing.
    results.brokenSurvivedCancel = !!fs.lstatSync(
      path.join(HOME, 'Documents', 'broken-link.bin'), { throwIfNoEntry: false });
    await js(selectBroken);
    await js(`document.querySelector('#trashFindersBtn').click()`);
    await waitFor(`document.querySelector('#mOk')`, 10000);
    await js(`document.querySelector('#mOk').click()`);
    await sleep(2000);
    results.brokenMovedToTrash = !fs.lstatSync(
      path.join(HOME, 'Documents', 'broken-link.bin'), { throwIfNoEntry: false });
    results.finderToast = await js(`document.querySelector('#toast').textContent`);
    await win.setSize(860, 560);
    await sleep(600);
    results.overflowMin = await js(
      `document.documentElement.scrollWidth>document.documentElement.clientWidth`);
    await js(`document.documentElement.style.fontSize='20px'`);
    await sleep(400);
    results.overflowLargeFont = await js(
      `document.documentElement.scrollWidth>document.documentElement.clientWidth`);
    await js(`document.documentElement.style.fontSize=''`);
    await win.setSize(1180, 800);
    for (const v of ['guide', 'support', 'overview', 'analyzer', 'overview']) {
      await clickView(v);
    }
    results.finalOverview = await waitFor(`document.querySelector('#rootUsage')`, 30000);
    results.overflow = await js(
      `document.documentElement.scrollWidth>document.documentElement.clientWidth`);
    await fsp.writeFile(path.join(shotDir, 'screenshot-simulate.png'),
      (await win.webContents.capturePage()).toPNG()).catch(() => {});
    console.log('SIMULATE ' + JSON.stringify(results));
  }
  app.quit();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => { sweepStaleBenchFiles(); createWindow(); });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    if (activeJob) {
      activeJob.token.cancelled = true;
      if (activeJob.child) killChildTree(activeJob.child, 'SIGTERM');
    }
    for (const c of children) killChildTree(c, 'SIGTERM');
  });
}
