'use strict';
const api = window.diskForge;
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>\"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']; let v = n, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}
const fmtNum = n => Number(n || 0).toLocaleString('en-US');
const fmtDate = ms => ms ? new Date(ms).toLocaleDateString('en-GB',
  { year: 'numeric', month: 'short', day: 'numeric' }) : 'unknown';
const band = pct => pct >= 95 ? 'Critical' : pct >= 85 ? 'High' : pct >= 70 ? 'Moderate' : 'Healthy';
const bandClass = pct => pct >= 95 ? 'bad' : pct >= 85 ? 'warn' : pct >= 70 ? 'warn' : 'ok';

const VIEWS = [
  ['overview', 'Overview', 'Your storage at a glance'],
  ['filesystems', 'Filesystems', 'Mounted filesystems, space, and inodes'],
  ['devices', 'Devices and health', 'Disks, partitions, SMART, removable media'],
  ['analyzer', 'Space analyzer', 'Where the space in a folder goes'],
  ['duplicates', 'Duplicate finder', 'Identical files by SHA-256 hash'],
  ['cleanup', 'Cleanup', 'Preview first, clean only what you select'],
  ['insights', 'Insights', 'History, trend, alerts, reports, finders'],
  ['benchmark', 'Benchmark', 'Sequential speed on a temporary file'],
  ['guide', 'Guide', 'How DiskForge works'],
  ['support', 'Support and Pro', 'Sponsor and Pro path'],
];
let current = 'overview';
let historyStack = [];
let cleanupData = null;
let jobRunning = false;
let jobKind = '';
let viewGen = 0; // bumped on every navigation; stale async results check it
const cleanupChecked = new Set(); // selections survive navigation/refresh
const jobSelections = { analyzeMode: 'home', dupesMode: 'home', dupesMin: '1024', findersMode: 'home', findersAge: '90' };

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 4200);
}
function loading(label) {
  $('#content').innerHTML =
    `<div class="loading"><div class="spinner"></div><span>${esc(label)}</span></div>`;
}
function confirmModal(title, bodyHtml, confirmLabel, danger) {
  const root = $('#modalRoot');
  // A second modal replacing the first would leave the first promise
  // unresolved forever (and its Escape handler armed against the new one).
  if (root.firstChild) return Promise.resolve(false);
  return new Promise(resolve => {
    const previouslyFocused = document.activeElement;
    root.innerHTML = `<div class="modal-back"><div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2><div>${bodyHtml}</div>
      <div class="actions"><button class="btn ghost" id="mCancel">Cancel</button>
      <button class="btn ${danger ? 'danger' : ''}" id="mOk">${esc(confirmLabel)}</button></div></div></div>`;
    const done = v => {
      root.innerHTML = '';
      document.removeEventListener('keydown', onKey);
      if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus();
      resolve(v);
    };
    const onKey = e => {
      if (e.key === 'Escape') done(false);
      if (e.key === 'Tab') { // keep focus inside the modal
        const btns = [$('#mCancel'), $('#mOk')];
        const idx = btns.indexOf(document.activeElement);
        e.preventDefault();
        btns[(idx + (e.shiftKey ? btns.length - 1 : 1)) % btns.length].focus();
      }
    };
    document.addEventListener('keydown', onKey);
    $('#mCancel').onclick = () => done(false);
    $('#mOk').onclick = () => done(true);
    root.querySelector('.modal-back').onclick = e => {
      if (e.target.classList.contains('modal-back')) done(false);
    };
    $('#mCancel').focus();
  });
}
function buildNav() {
  $('#nav').innerHTML = VIEWS.map(([id, label]) =>
    `<button class="nav-item ${id === current ? 'active' : ''}" data-view="${id}"><span class="dot"></span>${esc(label)}</button>`).join('');
  document.querySelectorAll('.nav-item').forEach(b => b.onclick = () => show(b.dataset.view));
}
function show(view, push = true) {
  if (push && view !== current) historyStack.push(current);
  current = view;
  viewGen++;
  const meta = VIEWS.find(v => v[0] === view);
  $('#viewTitle').textContent = meta[1];
  $('#viewSub').textContent = meta[2];
  $('#backBtn').hidden = historyStack.length === 0;
  buildNav();
  $('#drawer').classList.remove('open'); $('#scrim').hidden = true;
  ({ overview: viewOverview, filesystems: viewFilesystems, devices: viewDevices,
     analyzer: viewAnalyzer, duplicates: viewDuplicates, cleanup: viewCleanup, insights: viewInsights,
     benchmark: viewBenchmark, guide: viewGuide, support: viewSupport }[view])();
}
const meter = pct =>
  `<div class="meter" data-pct="${Math.min(100, Math.max(0, Number(pct) || 0))}"><i></i></div>`;
/* CSP style-src 'self' blocks inline style attributes in innerHTML, so
   dynamic widths/positions are carried in data attributes and applied
   through CSSOM (element.style), which CSP allows. Call after every
   render that emits meters, treemap cells, or device-depth cells. */
function applyDynamicStyles(scope = document) {
  scope.querySelectorAll('.meter[data-pct]').forEach(m => {
    const fill = m.querySelector('i');
    if (fill) fill.style.width =
      Math.min(100, Math.max(0, Number(m.dataset.pct) || 0)) + '%';
  });
  scope.querySelectorAll('.treemap-cell').forEach(c => {
    c.style.left = (Number(c.dataset.x) || 0) + '%';
    c.style.top = (Number(c.dataset.y) || 0) + '%';
    c.style.width = (Number(c.dataset.w) || 0) + '%';
    c.style.height = (Number(c.dataset.h) || 0) + '%';
    if (/^#[0-9a-f]{6}$/i.test(c.dataset.bg || '')) c.style.background = c.dataset.bg;
  });
  scope.querySelectorAll('[data-depth]').forEach(td => {
    td.style.paddingLeft = (12 + Math.max(0, Number(td.dataset.depth) || 0) * 22) + 'px';
  });
}
const revealBtn = p => `<button class="btn ghost small" data-reveal="${esc(p)}">Reveal</button>`;
function bindReveal(scope = document) {
  scope.querySelectorAll('[data-reveal]').forEach(b => b.onclick = async () => {
    try { await api.reveal(b.dataset.reveal); }
    catch (e) { toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': Error: /, '')); }
  });
}
const cleanErr = e => String(e && e.message || e)
  .replace(/^Error invoking remote method '[^']+': Error: /, '');

async function viewOverview() {
  const gen = viewGen;
  loading('Reading storage…');
  try {
    const o = await api.overview();
    if (gen !== viewGen) return;
    const root = o.root || { percent: 0, total: 0, used: 0, avail: 0, mount: '/', fstype: '' };
    const circumference = 2 * Math.PI * 72;
    const offset = circumference * (1 - root.percent / 100);
    const fsCard = (title, f) => f ? `<div class="card"><h3>${esc(title)}</h3>
      <div class="big">${f.percent.toLocaleString('en-US')}%</div>
      <div class="sub">${esc(f.mount)} · ${esc(f.fstype)} · ${fmtBytes(f.used)} of ${fmtBytes(f.total)} used · ${fmtBytes(f.avail)} free</div>
      ${meter(f.percent)}</div>` : '';
    $('#content').innerHTML = `
      <div class="card hero">
        <div class="ring"><svg width="168" height="168" viewBox="0 0 168 168">
          <circle cx="84" cy="84" r="72" fill="none" stroke="#26262e" stroke-width="13"/>
          <circle cx="84" cy="84" r="72" fill="none" stroke="url(#g)" stroke-width="13"
            stroke-linecap="round" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}"/>
          <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#e8b93e"/><stop offset="1" stop-color="#e0232e"/>
          </linearGradient></defs></svg>
          <div class="center"><div class="score" id="rootUsage">${root.percent.toLocaleString('en-US')}%</div>
          <div class="label">root filesystem</div></div></div>
        <div class="hero-text">
          <h3 class="h19">Storage status: ${band(root.percent)}</h3>
          <p class="sub mb14">
            Home: ${esc(o.home)} · Scan engine: ${esc(o.scanner)} ·
            Removable-media tool: ${o.mountToolAvailable ? 'available' : 'not installed'}</p>
          <div class="toolbar m0">
            <button class="btn" data-goto="analyzer">Analyze space</button>
            <button class="btn ghost" data-goto="cleanup">Review cleanup</button>
            <button class="btn ghost" id="openHomeBtn">Open home folder</button>
          </div>
        </div>
      </div>
      ${alertBanner(o.alerts)}
      <div class="grid mt16">
        ${fsCard('Root filesystem', o.root)}
        ${o.homeFs && o.homeFs.mount !== (o.root && o.root.mount) ? fsCard('Home filesystem', o.homeFs) : ''}
        <div class="card"><h3>Filesystems</h3><div class="big">${fmtNum(o.filesystems.length)}</div>
          <div class="sub">real mounted filesystems (temporary kernel filesystems omitted)</div></div>
        <div class="card"><h3>Disks and partitions</h3>
          <div class="big">${fmtNum(o.deviceCount)} / ${fmtNum(o.partitionCount)}</div>
          <div class="sub">physical disks / partitions reported by the system</div></div>
        <div class="card"><h3>Trash</h3><div class="big">${fmtBytes(o.trashBytes)}</div>
          <div class="sub">${fmtNum(o.trashCount)} item(s) in the trash. Empty it from Cleanup, with preview and confirmation.</div></div>
      </div>
      <h2 class="section-title">Mounted filesystems</h2>
      <div class="card">${o.filesystems.slice(0, 8).map(f => `
        <div class="bar-row"><div class="name"><b>${esc(f.mount)}</b>
          <div class="sub fs12">${esc(f.filesystem)} · ${esc(f.fstype)}</div></div>
          ${meter(f.percent)}
          <div class="tar"><b>${f.percent.toLocaleString('en-US')}%</b>
          <div class="sub fs12">${fmtBytes(f.avail)} free</div></div></div>`).join('')
        || '<div class="empty">No filesystems reported.</div>'}</div>`;
    document.querySelectorAll('[data-goto]').forEach(b => b.onclick = () => show(b.dataset.goto));
    applyDynamicStyles($('#content'));
    $('#openHomeBtn').onclick = () => api.openHome().catch(e => toast(cleanErr(e)));
  } catch (e) {
    if (gen !== viewGen) return;
    $('#content').innerHTML = `<div class="empty">Could not read storage: ${esc(cleanErr(e))}</div>`;
  }
}

async function viewFilesystems() {
  const gen = viewGen;
  loading('Reading filesystems…');
  try {
    const rows = await api.filesystems();
    if (gen !== viewGen) return;
    $('#content').innerHTML = `<div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Mount</th><th>Device / type</th><th>Used</th><th>Free</th><th>Total</th>
      <th class="th-use">Use</th><th>Inodes</th></tr></thead><tbody>
      ${rows.map(f => `<tr>
        <td><b>${esc(f.mount)}</b></td>
        <td><span class="mono">${esc(f.filesystem)}</span><div class="sub">${esc(f.fstype)}</div></td>
        <td>${fmtBytes(f.used)}</td><td>${fmtBytes(f.avail)}</td><td>${fmtBytes(f.total)}</td>
        <td><b>${f.percent.toLocaleString('en-US')}%</b>
          <span class="pill ${bandClass(f.percent)}">${band(f.percent)}</span>${meter(f.percent)}</td>
        <td>${f.inodePercent == null || !f.inodesTotal ? '<span class="pill dim">not reported</span>'
          : `<b>${f.inodePercent.toLocaleString('en-US')}%</b><div class="sub">${fmtNum(f.inodesUsed)} of ${fmtNum(f.inodesTotal)}</div>`}</td>
      </tr>`).join('') || '<tr><td colspan="7" class="empty">No filesystems reported.</td></tr>'}
      </tbody></table></div>
      <p class="sub">Inode usage matters independently of bytes:
      a filesystem with no free inodes cannot create new files even when space remains.</p></div>`;
    applyDynamicStyles($('#content'));
  } catch (e) {
    if (gen !== viewGen) return;
    $('#content').innerHTML = `<div class="empty">${esc(cleanErr(e))}</div>`;
  }
}

async function viewDevices() {
  const gen = viewGen;
  loading('Reading block devices…');
  try {
    const [dev, smart] = await Promise.all([api.devices(), api.smart()]);
    if (gen !== viewGen) return;
    // Mirror core.isRemovableMedia: mounted only under a user-media root.
    const removable = d => ['part', 'disk'].includes(d.type) && d.path &&
      ((d.removable || d.hotplug) && d.mountpoint
        ? /^\/(media|run\/media|mnt)\/[^/]/.test(d.mountpoint)
        : (d.removable || d.hotplug));
    $('#content').innerHTML = `
      <div class="card"><h3 class="h17">Block devices</h3>
      ${dev.error ? `<p class="sub amber">${esc(dev.error)}</p>` : ''}
      <div class="table-wrap"><table>
      <thead><tr><th>Device</th><th>Size</th><th>Type</th><th>Filesystem</th><th>Mount</th><th>Media</th><th></th></tr></thead>
      <tbody>${dev.devices.map(d => `<tr>
        <td data-depth="${d.depth}"><b>${esc(d.name)}</b>
          <div class="sub mono">${esc(d.path)}</div>
          ${d.model ? `<div class="sub">${esc(d.model)}</div>` : ''}
          ${d.label ? `<div class="sub">Label: ${esc(d.label)}</div>` : ''}</td>
        <td>${d.size ? fmtBytes(d.size) : '—'}</td>
        <td>${esc(d.type)}</td>
        <td>${esc(d.fstype || '—')}</td>
        <td>${d.mountpoint ? `<span class="mono">${esc(d.mountpoint)}</span>` : '<span class="pill dim">not mounted</span>'}</td>
        <td>${d.type === 'disk' || d.type === 'part'
          ? `${d.rotational ? 'Rotational' : 'Solid-state'}${d.transport ? ' · ' + esc(d.transport) : ''}${d.removable || d.hotplug ? ' · removable' : ''}`
          : '—'}</td>
        <td>${removable(d) ? (d.mountpoint
          ? `<button class="btn ghost small" data-mount="unmount" data-dev="${esc(d.path)}">Unmount</button>`
          : `<button class="btn ghost small" data-mount="mount" data-dev="${esc(d.path)}">Mount</button>`) : ''}</td>
      </tr>`).join('') || '<tr><td colspan="7" class="empty">No block devices reported.</td></tr>'}
      </tbody></table></div>
      <p class="sub">${dev.mountToolAvailable
        ? 'Mount and unmount apply to removable media only and always ask for confirmation. System disks are never touched.'
        : 'The udisksctl tool is not installed on this system, so mounting removable media from DiskForge is unavailable. Devices above are read-only information.'}</p></div>
      <h2 class="section-title">SMART drive health</h2>
      <div class="card">${smart.available
        ? (smart.drives.map(d => `<div class="item"><label><b>${esc(d.path)}</b>
            ${d.model ? `<span class="path">${esc(d.model)}</span>` : ''}
            ${d.available ? `<div class="path">Health: ${esc(d.health || 'not reported')}
              ${d.tempC != null ? ' · ' + d.tempC + ' °C' : ''}
              ${d.powerOnHours != null ? ' · ' + fmtNum(d.powerOnHours) + ' power-on hours' : ''}
              ${d.powerCycles != null ? ' · ' + fmtNum(d.powerCycles) + ' power cycles' : ''}
              ${d.reallocated != null ? ' · reallocated sectors: ' + fmtNum(d.reallocated) : ''}
              ${d.pending != null ? ' · pending sectors: ' + fmtNum(d.pending) : ''}
              ${d.nvmeUsedPercent != null ? ' · NVMe life used: ' + d.nvmeUsedPercent + '%' : ''}
              ${d.nvmeSparePercent != null ? ' · NVMe spare: ' + d.nvmeSparePercent + '%' : ''}</div>`
            : `<div class="path">${esc(d.note)}</div>`}</label>
            ${d.available && d.health ? `<span class="pill ${d.health === 'Passed' ? 'ok' : 'bad'}">${esc(d.health)}</span>` : ''}
            </div>`).join('') || '<div class="empty">No disks to check.</div>')
        : `<p class="m0 muted">${esc(smart.reason)}</p>`}
        ${smart.truncated ? `<p class="sub">Showing the first 8 of ${smart.totalDisks} disks; SMART was not read for the rest.</p>` : ''}</div>`;
    applyDynamicStyles($('#content'));
    document.querySelectorAll('[data-mount]').forEach(b => b.onclick = async () => {
      const action = b.dataset.mount, device = b.dataset.dev;
      const ok = await confirmModal(`${action === 'mount' ? 'Mount' : 'Unmount'} removable media?`,
        `<p>${action === 'mount' ? 'Mount' : 'Unmount'} <b>${esc(device)}</b>?
         ${action === 'unmount' ? 'Close any files open from it first; unsaved data on the device could be lost.' : ''}</p>`,
        action === 'mount' ? 'Mount' : 'Unmount', action === 'unmount');
      if (!ok) return;
      try {
        const r = await api.mountAction(device, action);
        toast(r.message || 'Done.');
        if (current === 'devices') viewDevices();
      } catch (e) { toast(cleanErr(e)); }
    });
  } catch (e) {
    if (gen !== viewGen) return;
    $('#content').innerHTML = `<div class="empty">${esc(cleanErr(e))}</div>`;
  }
}

function jobToolbar(idPrefix, extraHtml = '') {
  const sel = v => jobSelections[idPrefix + 'Mode'] === v ? ' selected' : '';
  const runningHere = jobRunning && jobKind === idPrefix;
  return `<div class="toolbar">
    <label>Folder <select id="${idPrefix}Mode">
      <option value="home"${sel('home')}>Home folder</option>
      <option value="downloads"${sel('downloads')}>Downloads</option>
      <option value="documents"${sel('documents')}>Documents</option>
      <option value="pick"${sel('pick')}>Choose a folder…</option>
    </select></label>${extraHtml}
    <button class="btn" id="${idPrefix}Btn" ${jobRunning ? 'disabled' : ''}>${{ analyze: 'Analyze', dupes: 'Find duplicates', finders: 'Run finders' }[idPrefix] || 'Scan'}</button>
    <button class="btn danger" id="${idPrefix}Cancel" ${runningHere ? '' : 'hidden'}>Cancel scan</button>
    <span class="spacer"></span><span class="sub" id="${idPrefix}Status">${runningHere ? 'Scanning…' : ''}</span>
  </div>
  <div class="progress-wrap" id="${idPrefix}Progress" hidden>
    <div class="progress-track"><i id="${idPrefix}Bar"></i></div>
    <div class="progress-label" id="${idPrefix}ProgressLabel"></div>
  </div>`;
}
function wireProgress(prefix) {
  const off = api.onProgress(p => {
    const wrap = document.getElementById(prefix + 'Progress');
    if (!wrap) return;
    wrap.hidden = false;
    const label = document.getElementById(prefix + 'ProgressLabel');
    const bar = document.getElementById(prefix + 'Bar');
    if (p.phase === 'hash' && p.total) {
      bar.style.width = Math.round(100 * p.files / p.total) + '%';
      label.textContent = `Hashing candidate ${fmtNum(p.files)} of ${fmtNum(p.total)} · ${fmtBytes(p.bytes || 0)} hashed`;
    } else {
      bar.style.width = '35%';
      label.textContent = `Scanned ${fmtNum(p.files || 0)} files · ${fmtBytes(p.bytes || 0)} so far`;
    }
  });
  return off;
}
const TREEMAP_COLORS = ['#e8b93e', '#d9a62e', '#c98f1f', '#b97a1a', '#e0232e',
  '#c41d28', '#a81620', '#8f5a12', '#7a4d10', '#5e3c0d'];
function treemapHtml(items) {
  const clean = items.filter(i => i.bytes > 0).slice(0, 24);
  const total = clean.reduce((a, i) => a + i.bytes, 0);
  if (!total) return '<div class="empty">No folder data to draw.</div>';
  const rects = [];
  const layout = (list, x, y, w, h, sum) => {
    if (!list.length) return;
    if (list.length === 1) { rects.push({ ...list[0], x, y, w, h }); return; }
    let acc = 0, idx = 0;
    while (idx < list.length - 1 && acc + list[idx].bytes < sum / 2) { acc += list[idx].bytes; idx++; }
    if (!idx) { acc = list[0].bytes; idx = 1; }
    const frac = acc / sum;
    if (w >= h) {
      layout(list.slice(0, idx), x, y, w * frac, h, acc);
      layout(list.slice(idx), x + w * frac, y, w * (1 - frac), h, sum - acc);
    } else {
      layout(list.slice(0, idx), x, y, w, h * frac, acc);
      layout(list.slice(idx), x, y + h * frac, w, h * (1 - frac), sum - acc);
    }
  };
  layout(clean, 0, 0, 100, 100, total);
  return `<div class="treemap" role="img" aria-label="Treemap of folder sizes">${rects.map((r, i) => `
    <div class="treemap-cell" title="${esc(r.path)} — ${fmtBytes(r.bytes)}"
      data-x="${r.x}" data-y="${r.y}" data-w="${r.w}" data-h="${r.h}" data-bg="${TREEMAP_COLORS[i % TREEMAP_COLORS.length]}">
      ${r.w > 9 && r.h > 11 ? `<b>${esc(r.label)}</b><span>${fmtBytes(r.bytes)}</span>` : ''}
    </div>`).join('')}</div>`;
}
const fileRows = files => files.map(f => `<div class="item"><label>
  <span class="mono break-all">${esc(f.path)}</span>
  <span class="path">modified ${fmtDate(f.mtimeMs)}</span></label>
  <span class="size">${fmtBytes(f.bytes)}</span>${revealBtn(f.path)}</div>`).join('');

function viewAnalyzer() {
  $('#content').innerHTML = `
    <div class="card"><h3 class="h17">Analyze a folder</h3>
    <p class="sub">Read-only. Symbolic links are never followed,
    permission errors are counted, and the scan can be cancelled at any time.</p>
    ${jobToolbar('analyze')}</div>
    <div id="analyzeOut"></div>`;
  let off = null;
  $('#analyzeMode').onchange = e => { jobSelections.analyzeMode = e.target.value; };
  $('#analyzeCancel').onclick = () => api.cancel();
  $('#analyzeBtn').onclick = async () => {
    if (jobRunning) return;
    jobRunning = true; jobKind = 'analyze';
    $('#analyzeBtn').disabled = true;
    $('#analyzeCancel').hidden = false;
    $('#analyzeStatus').textContent = 'Scanning…';
    off = wireProgress('analyze');
    try {
      const r = await api.analyze($('#analyzeMode').value);
      if (current !== 'analyzer') return;
      if (r.cancelledPick) { $('#analyzeStatus').textContent = 'Folder choice cancelled.'; return; }
      if (r.cancelled) {
        $('#analyzeOut').innerHTML = `<div class="card mt16">
          <p class="m0">Scan cancelled. Nothing was changed.</p></div>`;
        return;
      }
      $('#analyzeOut').innerHTML = `<div id="analyzeResult">
        <div class="kv">
          <div class="cell"><small>Folder</small><strong class="fs14">${esc(r.root)}</strong></div>
          <div class="cell"><small>Total size</small><strong>${fmtBytes(r.totalBytes)}</strong></div>
          <div class="cell"><small>Files / folders</small><strong>${fmtNum(r.fileCount)} / ${fmtNum(r.dirCount)}</strong></div>
          <div class="cell"><small>Engine</small><strong>${esc(r.engine || '')}</strong></div>
        </div>
        <p id="analyzeSummary" class="sub">
          ${fmtBytes(r.totalBytes)} in ${fmtNum(r.fileCount)} files.
          ${r.errors ? fmtNum(r.errors) + ' unreadable item(s) were skipped and counted. ' : ''}
          ${r.symlinks ? fmtNum(r.symlinks) + ' symbolic link(s) were not followed. ' : ''}
          ${r.hardlinks ? fmtNum(r.hardlinks) + ' hard link(s) counted once. ' : ''}
          ${r.truncated ? 'The scan reached its file cap, so totals are a lower bound. ' : ''}</p>
        <h2 class="section-title">Top-level folders</h2>
        <div class="card">${treemapHtml(r.topLevel || [])}
          ${(r.topLevel || []).slice(0, 12).map(f => `
            <div class="bar-row"><div class="name">${esc(f.label)}</div>
            ${meter(r.totalBytes ? 100 * f.bytes / r.totalBytes : 0)}
            <div class="tar"><b>${fmtBytes(f.bytes)}</b></div></div>`).join('')}</div>
        <h2 class="section-title">Largest folders</h2>
        <div class="card">${(r.largestFolders || []).slice(0, 15).map(f => `
          <div class="item"><label><span class="mono break-all">${esc(f.path)}</span></label>
          <span class="size">${fmtBytes(f.bytes)}</span>${revealBtn(f.path)}</div>`).join('')
          || '<div class="empty">No folders found.</div>'}</div>
        <h2 class="section-title">Largest files</h2>
        <div class="card">${fileRows((r.largestFiles || []).slice(0, 25))
          || '<div class="empty">No files found.</div>'}</div>
        <h2 class="section-title">Large files untouched for over 90 days</h2>
        <div class="card">${fileRows((r.oldLargeFiles || []).slice(0, 25))
          || '<div class="empty">None found (over 10 MB and not modified in 90 days).</div>'}</div>
        <h2 class="section-title">File types</h2>
        <div class="card">${(r.byCategory || []).map(c => `
          <div class="bar-row"><div class="name">${esc(c.label)}
            <span class="sub">· ${fmtNum(c.files)} files</span></div>
          ${meter(r.totalBytes ? 100 * c.bytes / r.totalBytes : 0)}
          <div class="tar"><b>${fmtBytes(c.bytes)}</b></div></div>`).join('')}
          <p class="sub">Top extensions:
          ${(r.byExtension || []).slice(0, 10).map(x =>
            `${esc(x.label)} ${fmtBytes(x.bytes)}`).join(' · ')}</p></div>
      </div>`;
      applyDynamicStyles($('#analyzeOut'));
      bindReveal($('#analyzeOut'));
      $('#analyzeStatus').textContent = 'Scan complete.';
    } catch (e) {
      toast(cleanErr(e));
      $('#analyzeStatus').textContent = '';
    } finally {
      jobRunning = false; jobKind = '';
      if (off) off();
      const btn = $('#analyzeBtn');
      if (btn) { btn.disabled = false; $('#analyzeCancel').hidden = true;
        const p = $('#analyzeProgress'); if (p) p.hidden = true; }
    }
  };
}

function viewDuplicates() {
  $('#content').innerHTML = `
    <div class="card"><h3 class="h17">Find identical files</h3>
    <p class="sub">Files of equal size are hashed with SHA-256;
    only identical hashes are grouped. Nothing is deleted automatically. You may reveal a
    file, or move one specific copy to the trash after confirming that exact file.</p>
    ${jobToolbar('dupes', `<label>Minimum size <select id="dupesMin">
      <option value="1024"${jobSelections.dupesMin === '1024' ? ' selected' : ''}>1 KB</option>
      <option value="102400"${jobSelections.dupesMin === '102400' ? ' selected' : ''}>100 KB</option>
      <option value="1048576"${jobSelections.dupesMin === '1048576' ? ' selected' : ''}>1 MB</option></select></label>`)}</div>
    <div id="dupesOut"></div>`;
  let off = null;
  $('#dupesMode').onchange = e => { jobSelections.dupesMode = e.target.value; };
  $('#dupesMin').onchange = e => { jobSelections.dupesMin = e.target.value; };
  $('#dupesCancel').onclick = () => api.cancel();
  $('#dupesBtn').onclick = async () => {
    if (jobRunning) return;
    jobRunning = true; jobKind = 'dupes';
    $('#dupesBtn').disabled = true;
    $('#dupesCancel').hidden = false;
    $('#dupesStatus').textContent = 'Scanning…';
    off = wireProgress('dupes');
    try {
      const r = await api.dupes($('#dupesMode').value, Number($('#dupesMin').value));
      if (current !== 'duplicates') return;
      if (r.cancelledPick) { $('#dupesStatus').textContent = 'Folder choice cancelled.'; return; }
      if (r.cancelled) {
        $('#dupesOut').innerHTML = `<div class="card mt16">
          <p class="m0">Scan cancelled. Nothing was changed.</p></div>`;
        return;
      }
      $('#dupesOut').innerHTML = `<div id="dupesResult">
        <div class="kv">
          <div class="cell"><small>Folder</small><strong class="fs14">${esc(r.root)}</strong></div>
          <div class="cell"><small>Duplicate groups</small><strong>${fmtNum(r.totalGroups != null ? r.totalGroups : (r.groups || []).length)}</strong></div>
          <div class="cell"><small>Reclaimable (keeping one copy)</small><strong>${fmtBytes(r.reclaimable || 0)}</strong></div>
          <div class="cell"><small>Engine</small><strong>${esc(r.engine || '')}</strong></div>
        </div>
        <p id="dupesSummary" class="sub">
          ${fmtNum(r.scanned)} files at or above the minimum size, ${fmtNum(r.hashed)} hashed
          (${fmtBytes(r.hashedBytes || 0)}).
          ${r.errors ? fmtNum(r.errors) + ' unreadable item(s) were skipped. ' : ''}
          ${r.truncated ? 'A safety cap was reached, so results may be incomplete. ' : ''}
          ${r.groupsTruncated ? `Showing the first 200 of ${fmtNum(r.totalGroups)} duplicate groups; reclaimable total covers all groups. ` : ''}</p>
        <div class="card">${(r.groups || []).map(g => `
          <div class="dupe-group"><h4>${fmtNum(g.count)} identical copies · ${fmtBytes(g.size)} each ·
            reclaimable ${fmtBytes(g.reclaimable)}</h4>
            <div class="sub mono fs12 break-all">SHA-256 ${esc(g.hash)}</div>
            ${g.paths.map(p => `<div class="dupe-path"><span class="mono">${esc(p)}</span>
              ${revealBtn(p)}
              <button class="btn ghost small" data-trash-dupe="${esc(p)}">Move to trash…</button>
            </div>`).join('')}
            ${g.pathsTruncated ? `<div class="sub">Showing the first 100 of ${fmtNum(g.count)} copies.</div>` : ''}
          </div>`).join('') || '<div class="empty">No duplicates found at this minimum size.</div>'}</div>
      </div>`;
      bindReveal($('#dupesOut'));
      document.querySelectorAll('[data-trash-dupe]').forEach(b => b.onclick = async () => {
        const p = b.dataset.trashDupe;
        const ok = await confirmModal('Move this copy to trash?',
          `<p>Move exactly this file to the trash?</p><div class="list mono break-all">${esc(p)}</div>
           <p>It can be restored from the trash until the trash is emptied. Other copies are untouched.</p>`,
          'Move to trash', false);
        if (!ok) return;
        try {
          await api.trashDuplicate(p);
          toast('Moved to trash.');
          b.closest('.dupe-path').remove();
        } catch (e) { toast(cleanErr(e)); }
      });
      $('#dupesStatus').textContent = 'Scan complete.';
    } catch (e) {
      toast(cleanErr(e));
      $('#dupesStatus').textContent = '';
    } finally {
      jobRunning = false; jobKind = '';
      if (off) off();
      const btn = $('#dupesBtn');
      if (btn) { btn.disabled = false; $('#dupesCancel').hidden = true;
        const p = $('#dupesProgress'); if (p) p.hidden = true; }
    }
  };
}

async function viewCleanup() {
  const gen = viewGen;
  loading('Scanning cache, thumbnails, and trash (dry-run preview)…');
  try {
    cleanupData = await api.cleanupScan();
    if (gen !== viewGen) return;
    renderCleanup();
  } catch (e) {
    if (gen !== viewGen) return;
    $('#content').innerHTML = `<div class="empty">${esc(cleanErr(e))}</div>`;
  }
}
function renderCleanup() {
  const d = cleanupData;
  $('#content').innerHTML = `
    <div class="toolbar">
      <span class="sub">Dry-run preview. Select items, review the
      exact list, then confirm. Only allowlisted cache and trash paths can be removed.</span>
      <span class="spacer"></span>
      <button class="btn ghost" id="emptyTrashBtn" ${(d.categories.find(c => c.id === 'trash') || { items: [] }).items.length ? '' : 'disabled'}>Empty trash…</button>
      <button class="btn danger" id="cleanBtn">Clean selected…</button>
    </div>
    ${d.categories.map(c => `<div class="card cat">
      <div class="cat-head"><div><h3>${esc(c.title)}</h3><p>${esc(c.description)}</p></div>
      <div class="bytes">${fmtBytes(c.bytes)}</div></div>
      ${c.items.length ? c.items.slice(0, 1000).map(i => `<div class="item">
        <input type="checkbox" data-clean-path="${esc(i.path)}" data-clean-label="${esc(i.label)}"
          data-clean-bytes="${i.bytes}" aria-label="Select ${esc(i.label)}"
          ${cleanupChecked.has(i.path) ? 'checked' : ''}>
        <label><b>${esc(i.label)}</b><span class="path">${esc(i.path)} · ${fmtNum(i.files)} file(s)</span></label>
        <span class="size">${fmtBytes(i.bytes)}</span></div>`).join('')
        : '<div class="empty pad20">Nothing here.</div>'}
      ${(c.totalItems || c.items.length) > 1000 ? `<p class="sub">Showing the 1000 largest of ${fmtNum(c.totalItems || c.items.length)} items in this category. Clean some, then refresh to see more.</p>` : ''}
    </div>`).join('')}`;
  document.querySelectorAll('[data-clean-path]').forEach(cb => cb.onchange = () => {
    if (cb.checked) cleanupChecked.add(cb.dataset.cleanPath);
    else cleanupChecked.delete(cb.dataset.cleanPath);
  });
  const runPlan = async items => {
    if (!items.length) { toast('Select at least one item first.'); return; }
    let plan;
    try { plan = await api.cleanupPlan(items); }
    catch (e) { toast(cleanErr(e)); return; }
    const ok = await confirmModal('Confirm exact cleanup list',
      `<p>Permanently remove these ${fmtNum(plan.count)} item(s), freeing about
       <b>${fmtBytes(plan.bytes)}</b>? This cannot be undone. The plan expires in five minutes.</p>
       <div class="list">${plan.items.slice(0, 200).map(i =>
         `<div>${esc(i.label)} — ${fmtBytes(i.bytes)}<br>
          <span class="muted">${esc(i.path)}</span></div>`).join('')}
         ${plan.items.length > 200 ? `<div>…and ${fmtNum(plan.items.length - 200)} more item(s), all inside the allowlisted cache/trash folders.</div>` : ''}</div>`,
      'Remove these items', true);
    if (!ok) { toast('Cleanup cancelled. Nothing was removed.'); return; }
    try {
      const r = await api.cleanupExecute(plan.planId);
      const failed = r.results.filter(x => !x.ok);
      toast(failed.length
        ? `Freed about ${fmtBytes(r.freed)}; ${failed.length} item(s) failed: ${failed[0].error}`
        : `Cleanup complete. Freed about ${fmtBytes(r.freed)}.`);
      for (const i of plan.items) cleanupChecked.delete(i.path);
      if (current === 'cleanup') viewCleanup();
    } catch (e) { toast(cleanErr(e)); }
  };
  $('#cleanBtn').onclick = () => runPlan(
    [...document.querySelectorAll('[data-clean-path]:checked')].map(cb => ({
      path: cb.dataset.cleanPath, label: cb.dataset.cleanLabel,
      bytes: Number(cb.dataset.cleanBytes) || 0 })));
  const trashBtn = $('#emptyTrashBtn');
  if (trashBtn) trashBtn.onclick = () => {
    const trashCat = d.categories.find(c => c.id === 'trash');
    // Plans are capped at 20000 items; empty in batches, never dead-end.
    runPlan((trashCat ? trashCat.items : []).slice(0, 20000).map(i =>
      ({ path: i.path, label: i.label, bytes: i.bytes })));
  };
}

function viewBenchmark() {
  $('#content').innerHTML = `
    <div class="card"><h3 class="h17">Sequential disk benchmark</h3>
    <p class="sub">Writes and reads back a temporary file in your
    home folder, then deletes it — including on cancel. Read speed includes the operating
    system page cache, so both numbers are indicative, not laboratory measurements.</p>
    <div class="toolbar">
      <button class="btn" id="benchBtn" ${jobRunning ? 'disabled' : ''}>Run benchmark</button>
      <button class="btn danger" id="benchCancel" ${jobRunning && jobKind === 'benchmark' ? '' : 'hidden'}>Cancel</button>
      <span class="spacer"></span><span class="sub" id="benchStatus">${jobRunning && jobKind === 'benchmark' ? 'Running…' : ''}</span>
    </div>
    <div class="progress-wrap" id="benchProgress" hidden>
      <div class="progress-track"><i id="benchBar"></i></div>
      <div class="progress-label" id="benchProgressLabel"></div></div>
    <div id="benchOut"></div></div>`;
  let off = null;
  $('#benchCancel').onclick = () => api.cancel();
  $('#benchBtn').onclick = async () => {
    if (jobRunning) return;
    jobRunning = true; jobKind = 'benchmark';
    $('#benchBtn').disabled = true;
    $('#benchCancel').hidden = false;
    $('#benchStatus').textContent = 'Running…';
    off = api.onProgress(p => {
      const wrap = $('#benchProgress');
      if (!wrap) return;
      wrap.hidden = false;
      if (p.total) $('#benchBar').style.width = Math.round(100 * p.files / p.total) + '%';
      $('#benchProgressLabel').textContent =
        `${p.phase === 'write' ? 'Writing' : 'Reading'} temporary file…`;
    });
    try {
      const r = await api.benchmark();
      if (current !== 'benchmark') return;
      $('#benchOut').innerHTML = r.cancelled
        ? `<p id="benchResult" class="mt14">Benchmark cancelled. The temporary file was deleted.</p>`
        : `<div id="benchResult" class="kv">
            <div class="cell"><small>Test file</small><strong>${fmtBytes(r.bytes)}</strong></div>
            <div class="cell"><small>Sequential write</small><strong>${r.writeMBs.toLocaleString('en-US')} MB/s</strong></div>
            <div class="cell"><small>Sequential read (cached)</small><strong>${r.readMBs.toLocaleString('en-US')} MB/s</strong></div>
          </div><p class="sub">${esc(r.note)}</p>`;
      $('#benchStatus').textContent = r.cancelled ? 'Cancelled.' : 'Complete.';
    } catch (e) {
      toast(cleanErr(e));
      $('#benchStatus').textContent = '';
    } finally {
      jobRunning = false; jobKind = '';
      if (off) off();
      const btn = $('#benchBtn');
      if (btn) { btn.disabled = false; $('#benchCancel').hidden = true;
        const p = $('#benchProgress'); if (p) p.hidden = true; }
    }
  };
}

const alertBanner = alerts => (alerts && alerts.length) ? `
  <div class="card alert-card" role="alert"><h3 class="h17">Low-space alerts</h3>
  ${alerts.map(a => `<div class="item"><label><b>${esc(a.mount)}</b>
    <span class="path">${esc(a.reason)} · ${fmtBytes(a.avail)} free of ${fmtBytes(a.total)}</span></label>
    <span class="pill ${a.level === 'critical' ? 'bad' : 'warn'}">${esc(a.level)}</span></div>`).join('')}
  <p class="sub">Thresholds and desktop notifications are configured in Insights.</p></div>` : '';
function sparkline(points) {
  if (!points || points.length < 2)
    return '<div class="empty pad20">One snapshot so far. A trend line appears after snapshots at least a day apart.</div>';
  const pcts = points.map(p => p.percent);
  const min = Math.min(...pcts), max = Math.max(...pcts), span = Math.max(max - min, 1);
  const coords = points.map((p, i) =>
    `${(100 * i / (points.length - 1)).toFixed(1)},${(30 - 26 * (p.percent - min) / span).toFixed(1)}`).join(' ');
  return `<svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none" role="img"
    aria-label="Usage trend from ${min}% to ${max}%">
    <polyline points="${coords}" fill="none" stroke="#e8b93e" stroke-width="1.6"/></svg>
    <div class="sub fs12">${fmtDate(points[0].t)} (${min}%) to ${fmtDate(points[points.length - 1].t)} (${max}%)</div>`;
}
function projectionText(p) {
  if (!p || p.slopeBytesPerDay == null) return esc(p ? p.reason : '');
  const dir = p.slopeBytesPerDay > 0 ? 'growing' : p.slopeBytesPerDay < 0 ? 'shrinking' : 'flat';
  let text = `Usage is ${dir} by about ${fmtBytes(Math.abs(p.slopeBytesPerDay))} per day ` +
    `(${fmtNum(p.points)} snapshots over ${p.spanDays} days, confidence: ${p.confidence}). `;
  if (p.delta7Days != null) text += `Change in the last 7 days: ${p.delta7Days >= 0 ? '+' : '−'}${fmtBytes(Math.abs(p.delta7Days))}. `;
  if (p.delta30Days != null) text += `Change in the last 30 days: ${p.delta30Days >= 0 ? '+' : '−'}${fmtBytes(Math.abs(p.delta30Days))}. `;
  text += `Projected used in 30 days: ${fmtBytes(p.projectedUsed30Days)}; in 90 days: ${fmtBytes(p.projectedUsed90Days)}. `;
  text += p.daysToFull != null
    ? `At this rate it fills in about ${fmtNum(p.daysToFull)} days (around ${fmtDate(p.fullDate)}). ${p.reason}`
    : p.reason;
  return esc(text);
}
let insightsDirty = false;
async function viewInsights() {
  const gen = viewGen;
  loading('Reading usage history, alerts, and trends…');
  try {
    const d = await api.insights();
    if (gen !== viewGen) return;
    insightsDirty = false;
    const s = d.settings;
    $('#content').innerHTML = `
      <p id="insightsSummary" class="sub">${fmtNum(d.trends.length)} filesystem(s) tracked ·
        ${fmtNum(d.alerts.length)} active low-space alert(s). A snapshot is recorded when
        DiskForge reads storage, at most one refreshed point per filesystem every six hours,
        kept for 400 days on this computer only.</p>
      ${alertBanner(d.alerts)}
      <div class="card mt16" id="alertSettings"><h3 class="h17">Low-space alerts</h3>
        <p class="sub">Desktop notifications fire once when a filesystem newly crosses a
        threshold or escalates from warning to critical — never repeatedly for the same level.</p>
        <div class="toolbar">
          <label class="switch-row gap8"><span>Alerts enabled</span>
            <input type="checkbox" id="alertEnabled" ${s.enabled ? 'checked' : ''}></label>
          <label>Warning at % <input type="number" id="alertWarn" min="50" max="99" value="${s.warnPercent}"></label>
          <label>Critical at % <input type="number" id="alertCrit" min="51" max="100" value="${s.criticalPercent}"></label>
          <label>Minimum free (GB, 0 = off) <input type="number" id="alertMinFree" min="0" step="0.5"
            value="${s.minFreeBytes ? Math.round(s.minFreeBytes / 1000000000 * 10) / 10 : 0}"></label>
          <button class="btn" id="alertSaveBtn">Save alert settings</button>
        </div>
        <div class="toolbar">
          <span class="sub">Exportable storage report (filesystems, alerts, trend and projection${d.finders ? ', latest finder counts' : ''}):</span>
          <button class="btn ghost" id="exportCsvBtn">Save CSV report…</button>
          <button class="btn ghost" id="exportJsonBtn">Save JSON report…</button>
          <button class="btn ghost" id="printReportBtn">Print this report…</button>
        </div></div>
      <h2 class="section-title">Usage history, trend, and projection</h2>
      ${d.trends.map(t => `<div class="card mt16"><h3 class="h17">${esc(t.mount)}
        <span class="sub">${esc(t.filesystem)} · ${esc(t.fstype)} · ${fmtNum(t.points.length)} snapshot(s) shown</span></h3>
        ${sparkline(t.points)}
        <p class="sub">${projectionText(t.projection)}</p></div>`).join('')
        || '<div class="card"><div class="empty">No snapshots yet.</div></div>'}
      <h2 class="section-title">Finders: empty folders, broken links, largest by age</h2>
      <div class="card"><p class="sub">Read-only scan. Empty folders contain nothing in their
        whole subtree; broken symbolic links point at a missing target or loop; largest-by-age
        ranks old files by size × age. Select items to preview the exact list, then move them
        to the trash (recoverable until the trash is emptied). Every item is re-verified
        immediately before it moves; anything that changed is refused.</p>
      ${jobToolbar('finders', `<label>Minimum age <select id="findersAge">
        ${[0, 30, 90, 180, 365].map(v => `<option value="${v}"${String(jobSelections.findersAge) === String(v) ? ' selected' : ''}>${v === 0 ? 'Any age' : v + ' days'}</option>`).join('')}
        </select></label>`)}
      <div id="findersOut"></div></div>`;
    for (const id of ['alertEnabled', 'alertWarn', 'alertCrit', 'alertMinFree'])
      $('#' + id).onchange = () => { insightsDirty = true; };
    $('#alertSaveBtn').onclick = async () => {
      try {
        await api.alertSettings({ enabled: $('#alertEnabled').checked,
          warnPercent: Number($('#alertWarn').value),
          criticalPercent: Number($('#alertCrit').value),
          minFreeBytes: Math.round((Number($('#alertMinFree').value) || 0) * 1000000000) });
        insightsDirty = false;
        toast('Alert settings saved.');
        if (current === 'insights') viewInsights();
      } catch (e) { toast(cleanErr(e)); }
    };
    const doExport = async format => {
      try {
        const r = await api.exportReport(format);
        toast(r.cancelled ? 'Report export cancelled. Nothing was written.'
          : `Report saved to ${r.path} (${fmtBytes(r.bytes)}).`);
      } catch (e) { toast(cleanErr(e)); }
    };
    $('#exportCsvBtn').onclick = () => doExport('csv');
    $('#exportJsonBtn').onclick = () => doExport('json');
    $('#printReportBtn').onclick = async () => {
      try {
        const r = await api.printReport();
        if (!r.ok && !r.cancelled) toast(r.error || 'Printing failed.');
      } catch (e) { toast(cleanErr(e)); }
    };
    wireFinders();
  } catch (e) {
    if (gen !== viewGen) return;
    $('#content').innerHTML = `<div class="empty">${esc(cleanErr(e))}</div>`;
  }
}
function wireFinders() {
  let off = null;
  $('#findersMode').onchange = e => { jobSelections.findersMode = e.target.value; };
  $('#findersAge').onchange = e => { jobSelections.findersAge = e.target.value; };
  $('#findersCancel').onclick = () => api.cancel();
  $('#findersBtn').onclick = async () => {
    if (jobRunning) return;
    jobRunning = true; jobKind = 'finders';
    $('#findersBtn').disabled = true;
    $('#findersCancel').hidden = false;
    $('#findersStatus').textContent = 'Scanning…';
    off = wireProgress('finders');
    try {
      const r = await api.finders($('#findersMode').value, Number($('#findersAge').value));
      if (current !== 'insights') return;
      if (r.cancelledPick) { $('#findersStatus').textContent = 'Folder choice cancelled.'; return; }
      if (r.cancelled) {
        $('#findersOut').innerHTML = '<p class="m0">Scan cancelled. Nothing was changed.</p>';
        return;
      }
      const section = (title, items, total, truncatedNote, row) => `
        <h3 class="h17 mt16">${esc(title)} (${fmtNum(total)})</h3>
        ${items.length ? items.map(row).join('') : '<div class="empty pad20">None found.</div>'}
        ${truncatedNote ? `<p class="sub">${esc(truncatedNote)}</p>` : ''}`;
      const checkRow = (i, detail, size) => `<div class="item">
        <input type="checkbox" data-finder-path="${esc(i.path)}" aria-label="Select ${esc(i.path)}">
        <label><span class="mono break-all">${esc(i.path)}</span>
        <span class="path">${detail}</span></label>
        <span class="size">${size}</span>${i.kind === 'broken-link' ? '' : revealBtn(i.path)}</div>`;
      $('#findersOut').innerHTML = `<div id="findersResult">
        <p id="findersSummary" class="sub">${fmtNum(r.emptyDirCount)} empty folder(s),
          ${fmtNum(r.brokenLinkCount)} broken symbolic link(s),
          ${fmtNum(r.oldFileCount)} file(s) at or over ${fmtNum(r.minAgeDays)} days old
          (${fmtBytes(r.oldFileBytes)}) in ${esc(r.root)}.
          ${r.errors ? fmtNum(r.errors) + ' unreadable item(s) were skipped; nothing unreadable is claimed empty or broken. ' : ''}
          ${r.truncated ? 'A safety cap was reached, so results may be incomplete. ' : ''}</p>
        <div class="toolbar"><button class="btn danger" id="trashFindersBtn">Preview and move selected to trash…</button>
          <span class="sub" id="finderSelCount">Nothing selected.</span></div>
        ${section('Empty folders', r.emptyDirs, r.emptyDirCount,
          r.emptyDirsTruncated ? `Showing the first 200 of ${fmtNum(r.emptyDirCount)} empty folders. Move some, then scan again.` : '',
          i => checkRow(i, i.nestedEmpty ? 'contains only empty folders' : 'completely empty', '0 B'))}
        ${section('Broken symbolic links', r.brokenLinks, r.brokenLinkCount,
          r.brokenLinksTruncated ? `Showing the first 200 of ${fmtNum(r.brokenLinkCount)} broken links. Move some, then scan again.` : '',
          i => checkRow(i, `${esc(i.reason)} · points to ${esc(i.target)}`, '0 B'))}
        ${section('Largest files by age (size × age)', r.oldFiles, r.oldFileCount,
          r.oldFilesTruncated ? `Showing the top 100 of ${fmtNum(r.oldFileCount)} old files by size × age.` : '',
          i => checkRow(i, `${fmtNum(i.ageDays)} days old · modified ${fmtDate(i.mtimeMs)}`, fmtBytes(i.bytes)))}
      </div>`;
      bindReveal($('#findersOut'));
      const updateCount = () => {
        const n = document.querySelectorAll('[data-finder-path]:checked').length;
        $('#finderSelCount').textContent = n ? `${fmtNum(n)} item(s) selected.` : 'Nothing selected.';
      };
      document.querySelectorAll('[data-finder-path]').forEach(cb => cb.onchange = updateCount);
      $('#trashFindersBtn').onclick = async () => {
        const paths = [...document.querySelectorAll('[data-finder-path]:checked')]
          .map(cb => cb.dataset.finderPath);
        if (!paths.length) { toast('Select at least one item first.'); return; }
        const ok = await confirmModal('Move selected items to trash?',
          `<p>Move exactly these ${fmtNum(paths.length)} item(s) to the trash?
           They can be restored until the trash is emptied. Each item is re-verified
           first; anything that changed since the scan is refused.</p>
           <div class="list mono break-all">${paths.slice(0, 100).map(p => `<div>${esc(p)}</div>`).join('')}
           ${paths.length > 100 ? `<div>…and ${fmtNum(paths.length - 100)} more item(s).</div>` : ''}</div>`,
          'Move to trash', false);
        if (!ok) { toast('Cancelled. Nothing was moved.'); return; }
        try {
          const res = await api.trashFinders(paths);
          const failed = res.results.filter(x => !x.ok);
          for (const x of res.results) if (x.ok) {
            const cb = document.querySelector(`[data-finder-path="${CSS.escape(x.path)}"]`);
            if (cb) cb.closest('.item').remove();
          }
          updateCount();
          toast(failed.length
            ? `Moved ${fmtNum(res.moved)} item(s); ${fmtNum(failed.length)} refused: ${failed[0].error}`
            : `Moved ${fmtNum(res.moved)} item(s) to trash, freeing about ${fmtBytes(res.freed)}.`);
        } catch (e) { toast(cleanErr(e)); }
      };
      $('#findersStatus').textContent = 'Scan complete.';
    } catch (e) {
      toast(cleanErr(e));
      const st = $('#findersStatus'); if (st) st.textContent = '';
    } finally {
      jobRunning = false; jobKind = '';
      if (off) off();
      const btn = $('#findersBtn');
      if (btn) { btn.disabled = false; $('#findersCancel').hidden = true;
        const p = $('#findersProgress'); if (p) p.hidden = true; }
    }
  };
}

function viewGuide() {
  $('#content').innerHTML = `<div class="card guide">${window.DF_GUIDE.map(([t, b]) =>
    `<h3>${esc(t)}</h3><p>${esc(b)}</p>`).join('')}</div>`;
}
function viewSupport() {
  $('#content').innerHTML = `<div class="card guide">
    <h3 class="mt0">DiskForge</h3>
    <p>DiskForge is free to use. A paid Pro path is prepared in the architecture —
    feature entitlements and license-key activation — but no Pro checkout or license
    activation is active in this release. The free version is complete for storage
    analysis, duplicate finding, safe cleanup, and benchmarking.</p>
    <h3>Pro (prepared, not active)</h3>
    <p>Planned Pro capabilities will be announced with the official release. Until then every
    feature in this build is available without payment or an account.</p>
    <h3>Sponsor</h3>
    <p>You can support A.R.J voluntarily through the coffee icon in this app, which opens the official donate page. No feature is locked behind a donation.</p>
    <h3>Contributor credit</h3>
    <p>A verified bug reporter may opt in to be credited by chosen display name and GitHub
    profile as a development contributor. A.R.J remains the owner.</p>
    <h3>License</h3>
    <p>Proprietary A.R.J License. Builds are unsigned; no trusted Linux signing identity is claimed.</p>
  </div>`;
}

$('#menuBtn').onclick = () => {
  const open = $('#drawer').classList.toggle('open');
  $('#scrim').hidden = !open;
};
$('#scrim').onclick = () => { $('#drawer').classList.remove('open'); $('#scrim').hidden = true; };
$('#backBtn').onclick = () => {
  const prev = historyStack.pop();
  if (prev) show(prev, false);
  $('#backBtn').hidden = historyStack.length === 0;
};
$('#refreshBtn').onclick = () => {
  // Re-rendering mid-job would wipe the progress and Cancel controls.
  if (jobRunning) { toast('A disk job is running. Cancel it or wait for it to finish.'); return; }
  show(current, false);
};
const motionBox = $('#reduceMotion');
let savedMotion = null;
try { savedMotion = localStorage.getItem('diskforge-reduce-motion'); } catch {}
if (savedMotion === '1' ||
    (savedMotion === null && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
  motionBox.checked = true; document.body.classList.add('reduced-motion');
}
motionBox.onchange = () => {
  document.body.classList.toggle('reduced-motion', motionBox.checked);
  try { localStorage.setItem('diskforge-reduce-motion', motionBox.checked ? '1' : '0'); } catch {}
};
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { $('#drawer').classList.remove('open'); $('#scrim').hidden = true; }
});
show('overview', false);

/* ---------- Back law (2026-12-17) ----------
   Internal Back/navigation is immediate unless unsaved changes or a running
   operation would be lost; then a clear Keep/Discard (or Stay/Cancel)
   choice is shown. The renderer also reports dirty/running state to the
   main process, which asks Stay / Exit before the window closes. */
function backLawConfirm({ title, body, keepLabel = 'Keep editing', discardLabel = 'Discard' }) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', title);
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;' +
      'align-items:center;justify-content:center;padding:18px;box-sizing:border-box;' +
      'background:rgba(0,0,0,.72)';
    const card = document.createElement('div');
    card.style.cssText = 'box-sizing:border-box;width:min(440px,92vw);max-height:88vh;overflow:auto;' +
      'background:linear-gradient(160deg,#1c1a17,#0a0a0c 55%);color:#f5efe2;' +
      'border:1px solid #e8b33c;border-radius:16px;padding:22px;' +
      'box-shadow:0 18px 50px rgba(0,0,0,.65),inset 0 1px 0 rgba(255,255,255,.14);' +
      'font:15px/1.5 system-ui,sans-serif';
    const h = document.createElement('h2');
    h.textContent = title;
    h.style.cssText = 'margin:0 0 10px;font-size:19px;color:#ffd977;overflow-wrap:anywhere';
    const p = document.createElement('p');
    p.textContent = body;
    p.style.cssText = 'margin:0 0 18px;color:#e8e0cd;overflow-wrap:anywhere';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap';
    const keep = document.createElement('button');
    keep.type = 'button'; keep.textContent = keepLabel;
    keep.style.cssText = 'min-height:44px;padding:10px 18px;border-radius:10px;cursor:pointer;' +
      'background:transparent;color:#ffd977;border:1px solid #e8b33c;font:inherit;font-weight:600';
    const discard = document.createElement('button');
    discard.type = 'button'; discard.textContent = discardLabel;
    discard.style.cssText = 'min-height:44px;padding:10px 18px;border-radius:10px;cursor:pointer;' +
      'background:linear-gradient(160deg,#ff4d55,#b3001b);color:#fff;border:1px solid #ff8a90;' +
      'font:inherit;font-weight:700;box-shadow:inset 0 1px 0 rgba(255,255,255,.35)';
    const done = value => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(value);
    };
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
    };
    document.addEventListener('keydown', onKey, true);
    keep.addEventListener('click', () => done(false));
    discard.addEventListener('click', () => done(true));
    overlay.addEventListener('click', e => { if (e.target === overlay) done(false); });
    row.append(keep, discard);
    card.append(h, p, row);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    keep.focus();
  });
}
let __backLawLastState = '';
function backLawReport(bridge, dirty, running, detail) {
  const state = { dirty: !!dirty, running: !!running, detail: detail || '' };
  const key = JSON.stringify(state);
  if (key === __backLawLastState) return;
  __backLawLastState = key;
  try {
    if (bridge && typeof bridge.reportExitState === 'function') bridge.reportExitState(state);
  } catch { /* main process also tracks running work itself */ }
}
function backLawWatch(bridge, check) {
  const tick = () => {
    try {
      const r = check() || {};
      backLawReport(bridge, r.dirty, r.running, r.detail);
    } catch { /* a transient DOM state must never break the app */ }
  };
  tick();
  setInterval(tick, 600);
}

backLawWatch(window.diskForge, () => ({
  dirty: !!insightsDirty,
  running: !!jobRunning,
  detail: jobRunning ? 'A disk job is running.'
    : insightsDirty ? 'Alert settings have unsaved changes.' : '',
}));
