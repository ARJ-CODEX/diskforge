'use strict';
// DiskForge main process by A.R.J. Sandboxed renderer, narrow validated IPC,
// no shell anywhere: every external tool is spawned with an argument array.
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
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
let lastDupePaths = new Set();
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
    let out = '', err = '', done = false, child;
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true }); }
    catch (e) { return resolve({ code: -1, out, err: String(e) }); }
    children.add(child);
    let hardTimer = null;
    const timer = setTimeout(() => {
      killChildTree(child, 'SIGKILL');
      hardTimer = setTimeout(() => finish(-1), 1500);
    }, timeoutMs);
    const cancelExitWatch = watchChildExit(child, code => finish(code));
    child.stdout.on('data', d => { if (out.length < 8_000_000) out += d; });
    child.stderr.on('data', d => { if (err.length < 200_000) err += d; });
    child.on('error', e => finish(-1, String(e)));
    child.on('close', code => finish(code == null ? -1 : code));
    function finish(code, e) {
      if (done) return; done = true;
      clearTimeout(timer); if (hardTimer) clearTimeout(hardTimer);
      cancelExitWatch(); children.delete(child);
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
    child.stdout.on('data', d => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'progress') sendProgress({ jobId: job.id, kind: job.kind, ...obj });
          else if (obj.type === 'result') result = obj;
        } catch {}
      }
    });
    child.stderr.on('data', () => {});
    child.on('error', () => finish(null));
    child.on('close', code => {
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

async function filesystems() {
  const [df, dfi] = await Promise.all([
    run('df', ['-P', '-B1', '-T'], 15000),
    run('df', ['-Pi'], 15000),
  ]);
  return core.mergeInodes(core.parseDf(df.out), core.parseDfInodes(dfi.out));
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
  const tool = findTool(['/usr/sbin/smartctl', '/usr/bin/smartctl', '/sbin/smartctl']);
  if (!tool) {
    return { available: false, drives: [],
      reason: 'SMART health tool (smartctl) is not installed on this system, so drive health cannot be read. No values are estimated.' };
  }
  if (!lastDevices.length) await devices();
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
  const bin = scannerPath();
  if (bin && paths.length) {
    const r = await run(bin, ['sizes', ...paths], 180000);
    if (r.code === 0) {
      const rows = r.out.trim().split('\n').filter(Boolean)
        .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      if (rows.length === paths.length) return rows;
    }
  }
  const rows = [];
  for (const p of paths) rows.push(await scan.dirSize(p));
  return rows;
}

async function trashInfo() {
  const filesDir = path.join(HOME, '.local/share/Trash/files');
  const infoDir = path.join(HOME, '.local/share/Trash/info');
  let items = [];
  for (const dir of [filesDir, infoDir]) {
    try {
      const names = (await fsp.readdir(dir, { withFileTypes: true }))
        .filter(e => !e.isSymbolicLink()).map(e => path.join(dir, e.name));
      items.push(...(await dirSizes(names)).map(r => ({
        id: r.path, label: path.basename(r.path), path: r.path,
        bytes: r.bytes, files: r.files, kind: 'path',
        group: dir === filesDir ? 'trash' : 'trash-info',
      })));
    } catch {}
  }
  items = core.sortBySizeDesc(items);
  return { items, bytes: items.reduce((a, i) => a + i.bytes, 0),
    count: items.filter(i => i.group === 'trash').length };
}

async function cleanupScan() {
  const cacheDir = path.join(HOME, '.cache');
  let cacheItems = [];
  try {
    const names = (await fsp.readdir(cacheDir, { withFileTypes: true }))
      .filter(e => !e.isSymbolicLink()).map(e => path.join(cacheDir, e.name));
    cacheItems = core.sortBySizeDesc(await dirSizes(names))
      .filter(r => r.bytes > 0)
      .map(r => ({ id: r.path, label: path.basename(r.path), path: r.path,
        bytes: r.bytes, files: r.files, kind: 'path' }));
  } catch {}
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
  for (const c of categories) c.bytes = c.items.reduce((a, i) => a + i.bytes, 0);
  return { categories, trashBytes: trash.bytes, trashCount: trash.count,
    totalBytes: categories.reduce((a, c) => a + c.bytes, 0) };
}

function makePlan(items) {
  const id = crypto.randomBytes(16).toString('hex');
  plans.set(id, { items, expires: Date.now() + 5 * 60 * 1000 });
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
      // Lexical checks cannot see symlinked intermediate directories
      // (for example ~/.cache -> /etc). Resolve and re-check the real
      // path against the real home before removing anything.
      const realHome = await fsp.realpath(HOME);
      const realTarget = await fsp.realpath(item.path);
      if (!core.isSafeCleanTarget(realHome, realTarget))
        throw new Error('Blocked unsafe path');
      await fsp.rm(item.path, { recursive: true, force: false });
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
    } else if (kind === 'dupes') {
      const minSize = [1024, 102400, 1048576].includes(extra.minSize) ? extra.minSize : 1024;
      result = await runScanner(['dupes', root, String(minSize), '200000'], job);
      if (!result) {
        result = await scan.findDuplicates(root, { minSize, token: job.token,
          onProgress: p => sendProgress({ jobId: job.id, kind, type: 'progress', ...p }) });
      }
      if (result && !result.cancelled && Array.isArray(result.groups)) {
        lastDupePaths = new Set(result.groups.flatMap(g => g.paths));
      }
    }
    return { jobId: job.id, root, ...(result || { cancelled: true }) };
  } finally { /* claim released by startJob wrapper */ }
}

async function mountAction(devicePath, action) { return withDiskClaim('mount', () => mountActionClaimed(devicePath, action)); }
async function mountActionClaimed(devicePath, action) {
  if (!core.validateDevicePath(devicePath)) throw new Error('Invalid device');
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
  try {
    const chunk = crypto.randomBytes(1024 * 1024);
    let handle = await fsp.open(file, 'wx');
    const w0 = process.hrtime.bigint();
    for (let written = 0; written < bytes; written += chunk.length) {
      if (job.token.cancelled) throw new Error('cancelled');
      await handle.write(chunk);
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
    const readMs = Number(process.hrtime.bigint() - r0) / 1e6;
    await handle.close(); handle = null;
    return { jobId: job.id, ...core.benchmarkStats(bytes, writeMs, readMs),
      note: 'Sequential test on a temporary file in your home folder, deleted afterwards. ' +
        'Read speed includes the operating system page cache, so treat both numbers as indicative, not as a laboratory result.' };
  } catch (e) {
    if (job.token.cancelled) return { jobId: job.id, cancelled: true };
    throw e;
  } finally {
    await fsp.rm(file, { force: true }).catch(() => {});
  }
}

async function overview() {
  const [fsList, dev, trash] = await Promise.all([filesystems(), devices(), trashInfo()]);
  const root = fsList.find(f => f.mount === '/') || fsList[0] || null;
  const home = fsList.find(f => HOME === f.mount || HOME.startsWith(f.mount + '/')) || root;
  return { home: HOME, filesystems: fsList, root, homeFs: home,
    deviceCount: dev.devices.filter(d => d.type === 'disk').length,
    partitionCount: dev.devices.filter(d => d.type === 'part').length,
    mountToolAvailable: dev.mountToolAvailable,
    trashBytes: trash.bytes, trashCount: trash.count,
    scanner: scannerPath() ? 'Rust scanner' : 'Node fallback' };
}

function guard(event) {
  const frame = event.senderFrame;
  if (!frame || !String(frame.url || '').startsWith('file://')) throw new Error('Blocked sender');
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
handle('df:cleanup-plan', ({ items }) => {
  if (!Array.isArray(items) || !items.length || items.length > 1000) {
    throw new Error('Select at least one item');
  }
  const clean = items.map(i => ({
    label: String(i.label || '').slice(0, 200),
    path: String(i.path || ''), bytes: Number(i.bytes) || 0,
  }));
  for (const i of clean) {
    if (!core.isSafeCleanTarget(HOME, i.path)) throw new Error('Blocked unsafe path: ' + i.label);
  }
  return { planId: makePlan(clean), bytes: clean.reduce((a, i) => a + i.bytes, 0),
    count: clean.length, items: clean };
});
handle('df:cleanup-execute', ({ planId }) => backLawTrack(() => executePlan(String(planId))));
handle('df:mount-action', ({ devicePath, action }) =>
  backLawTrack(() => mountAction(String(devicePath), String(action))));
handle('df:benchmark', () => benchmark());
handle('df:reveal', async ({ target }) => {
  const p = String(target || '');
  if (!path.isAbsolute(p) || p.includes('\0') || !core.isSafeScanRoot(p)) {
    throw new Error('Invalid path');
  }
  const real = await fsp.realpath(p).catch(() => null);
  if (!real || !core.isSafeScanRoot(real)) throw new Error('Invalid path');
  const st = await fsp.lstat(real).catch(() => null);
  if (!st) throw new Error('That item no longer exists.');
  if (st.isDirectory()) await shell.openPath(real);
  else shell.showItemInFolder(real);
  return { ok: true };
});
handle('df:trash-duplicate', ({ target }) => withDiskClaim('trash-duplicate', async () => {
  const p = String(target || '');
  if (!lastDupePaths.has(p)) {
    throw new Error('Only files from the latest duplicate scan can be moved to trash here.');
  }
  const st = await fsp.lstat(p).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile()) throw new Error('Refused: not a regular file.');
  const real = await fsp.realpath(p).catch(() => null);
  if (!real || !core.isSafeScanRoot(real)) throw new Error('Refused: not a regular file.');
  await shell.trashItem(p);
  lastDupePaths.delete(p);
  return { ok: true };
}));
handle('df:open-home', async () => { await shell.openPath(HOME); return { ok: true }; });

/* Back law (2026-12-17): closing the window asks Stay / Exit first,
   with stronger wording while work is running; a confirmed exit runs
   cleanup and waits for it, leaving no zombie processes. */
let backLawBusy = 0;
function backLawTrack(fn) {
  backLawBusy++;
  return Promise.resolve().then(fn).finally(() => { backLawBusy--; });
}
const backLaw = installBackLaw({
  app, dialog, ipcMain, appName: 'DiskForge',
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
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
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
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    if (activeJob) {
      activeJob.token.cancelled = true;
      if (activeJob.child) killChildTree(activeJob.child, 'SIGTERM');
    }
    for (const c of children) killChildTree(c, 'SIGTERM');
  });
}
