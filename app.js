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
  ['benchmark', 'Benchmark', 'Sequential speed on a temporary file'],
  ['guide', 'Guide', 'How DiskForge works'],
  ['support', 'Support and Pro', 'Sponsor and Pro path'],
];
let current = 'overview';
let historyStack = [];
let cleanupData = null;
let jobRunning = false;

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 4200);
}
function loading(label) {
  $('#content').innerHTML =
    `<div class="loading"><div class="spinner"></div><span>${esc(label)}</span></div>`;
}
function confirmModal(title, bodyHtml, confirmLabel, danger) {
  return new Promise(resolve => {
    const root = $('#modalRoot');
    root.innerHTML = `<div class="modal-back"><div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2><div>${bodyHtml}</div>
      <div class="actions"><button class="btn ghost" id="mCancel">Cancel</button>
      <button class="btn ${danger ? 'danger' : ''}" id="mOk">${esc(confirmLabel)}</button></div></div></div>`;
    const done = v => { root.innerHTML = ''; document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = e => { if (e.key === 'Escape') done(false); };
    document.addEventListener('keydown', onKey);
    $('#mCancel').onclick = () => done(false);
    $('#mOk').onclick = () => done(true);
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
  const meta = VIEWS.find(v => v[0] === view);
  $('#viewTitle').textContent = meta[1];
  $('#viewSub').textContent = meta[2];
  $('#backBtn').hidden = historyStack.length === 0;
  buildNav();
  $('#drawer').classList.remove('open'); $('#scrim').hidden = true;
  ({ overview: viewOverview, filesystems: viewFilesystems, devices: viewDevices,
     analyzer: viewAnalyzer, duplicates: viewDuplicates, cleanup: viewCleanup,
     benchmark: viewBenchmark, guide: viewGuide, support: viewSupport }[view])();
}
const meter = pct => `<div class="meter"><i style="width:${Math.min(100, Math.max(0, pct))}%"></i></div>`;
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
  loading('Reading storage…');
  try {
    const o = await api.overview();
    if (current !== 'overview') return;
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
        <div style="flex:1 1 260px;min-width:0">
          <h3 style="color:var(--text);font-size:19px;margin:0 0 6px">Storage status: ${band(root.percent)}</h3>
          <p class="sub" style="color:var(--muted);margin:0 0 14px">
            Home: ${esc(o.home)} · Scan engine: ${esc(o.scanner)} ·
            Removable-media tool: ${o.mountToolAvailable ? 'available' : 'not installed'}</p>
          <div class="toolbar" style="margin:0">
            <button class="btn" data-goto="analyzer">Analyze space</button>
            <button class="btn ghost" data-goto="cleanup">Review cleanup</button>
            <button class="btn ghost" id="openHomeBtn">Open home folder</button>
          </div>
        </div>
      </div>
      <div class="grid" style="margin-top:16px">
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
          <div class="sub" style="color:var(--muted);font-size:12px">${esc(f.filesystem)} · ${esc(f.fstype)}</div></div>
          ${meter(f.percent)}
          <div style="text-align:right"><b>${f.percent.toLocaleString('en-US')}%</b>
          <div class="sub" style="color:var(--muted);font-size:12px">${fmtBytes(f.avail)} free</div></div></div>`).join('')
        || '<div class="empty">No filesystems reported.</div>'}</div>`;
    document.querySelectorAll('[data-goto]').forEach(b => b.onclick = () => show(b.dataset.goto));
    $('#openHomeBtn').onclick = () => api.openHome().catch(e => toast(cleanErr(e)));
  } catch (e) {
    $('#content').innerHTML = `<div class="empty">Could not read storage: ${esc(cleanErr(e))}</div>`;
  }
}

async function viewFilesystems() {
  loading('Reading filesystems…');
  try {
    const rows = await api.filesystems();
    if (current !== 'filesystems') return;
    $('#content').innerHTML = `<div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Mount</th><th>Device / type</th><th>Used</th><th>Free</th><th>Total</th>
      <th style="min-width:150px">Use</th><th>Inodes</th></tr></thead><tbody>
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
      <p class="sub" style="color:var(--muted)">Inode usage matters independently of bytes:
      a filesystem with no free inodes cannot create new files even when space remains.</p></div>`;
  } catch (e) {
    $('#content').innerHTML = `<div class="empty">${esc(cleanErr(e))}</div>`;
  }
}

async function viewDevices() {
  loading('Reading block devices…');
  try {
    const [dev, smart] = await Promise.all([api.devices(), api.smart()]);
    if (current !== 'devices') return;
    const removable = d => (d.removable || d.hotplug ||
      /^\/(media|run\/media|mnt)(\/|$)/.test(d.mountpoint || '')) &&
      ['part', 'disk'].includes(d.type) && d.path &&
      !['/', '/home', '/boot', '/boot/efi'].includes(d.mountpoint);
    $('#content').innerHTML = `
      <div class="card"><h3 style="color:var(--text);font-size:17px">Block devices</h3>
      ${dev.error ? `<p class="sub" style="color:var(--amber)">${esc(dev.error)}</p>` : ''}
      <div class="table-wrap"><table>
      <thead><tr><th>Device</th><th>Size</th><th>Type</th><th>Filesystem</th><th>Mount</th><th>Media</th><th></th></tr></thead>
      <tbody>${dev.devices.map(d => `<tr>
        <td style="padding-left:${12 + d.depth * 22}px"><b>${esc(d.name)}</b>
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
      <p class="sub" style="color:var(--muted)">${dev.mountToolAvailable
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
        : `<p style="margin:0;color:var(--muted)">${esc(smart.reason)}</p>`}</div>`;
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
        viewDevices();
      } catch (e) { toast(cleanErr(e)); }
    });
  } catch (e) {
    $('#content').innerHTML = `<div class="empty">${esc(cleanErr(e))}</div>`;
  }
}

function jobToolbar(idPrefix, extraHtml = '') {
  return `<div class="toolbar">
    <label>Folder <select id="${idPrefix}Mode">
      <option value="home">Home folder</option>
      <option value="downloads">Downloads</option>
      <option value="documents">Documents</option>
      <option value="pick">Choose a folder…</option>
    </select></label>${extraHtml}
    <button class="btn" id="${idPrefix}Btn">${idPrefix === 'analyze' ? 'Analyze' : 'Find duplicates'}</button>
    <button class="btn danger" id="${idPrefix}Cancel" hidden>Cancel scan</button>
    <span class="spacer"></span><span class="sub" style="color:var(--muted)" id="${idPrefix}Status"></span>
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
      style="left:${r.x}%;top:${r.y}%;width:${r.w}%;height:${r.h}%;background:${TREEMAP_COLORS[i % TREEMAP_COLORS.length]}">
      ${r.w > 9 && r.h > 11 ? `<b>${esc(r.label)}</b><span>${fmtBytes(r.bytes)}</span>` : ''}
    </div>`).join('')}</div>`;
}
const fileRows = files => files.map(f => `<div class="item"><label>
  <span class="mono" style="word-break:break-all">${esc(f.path)}</span>
  <span class="path">modified ${fmtDate(f.mtimeMs)}</span></label>
  <span class="size">${fmtBytes(f.bytes)}</span>${revealBtn(f.path)}</div>`).join('');

function viewAnalyzer() {
  $('#content').innerHTML = `
    <div class="card"><h3 style="color:var(--text);font-size:17px">Analyze a folder</h3>
    <p class="sub" style="color:var(--muted)">Read-only. Symbolic links are never followed,
    permission errors are counted, and the scan can be cancelled at any time.</p>
    ${jobToolbar('analyze')}</div>
    <div id="analyzeOut"></div>`;
  let off = null;
  $('#analyzeCancel').onclick = () => api.cancel();
  $('#analyzeBtn').onclick = async () => {
    if (jobRunning) return;
    jobRunning = true;
    $('#analyzeBtn').disabled = true;
    $('#analyzeCancel').hidden = false;
    $('#analyzeStatus').textContent = 'Scanning…';
    off = wireProgress('analyze');
    try {
      const r = await api.analyze($('#analyzeMode').value);
      if (current !== 'analyzer') return;
      if (r.cancelledPick) { $('#analyzeStatus').textContent = 'Folder choice cancelled.'; return; }
      if (r.cancelled) {
        $('#analyzeOut').innerHTML = `<div class="card" style="margin-top:16px">
          <p style="margin:0">Scan cancelled. Nothing was changed.</p></div>`;
        return;
      }
      $('#analyzeOut').innerHTML = `<div id="analyzeResult">
        <div class="kv">
          <div class="cell"><small>Folder</small><strong style="font-size:14px">${esc(r.root)}</strong></div>
          <div class="cell"><small>Total size</small><strong>${fmtBytes(r.totalBytes)}</strong></div>
          <div class="cell"><small>Files / folders</small><strong>${fmtNum(r.fileCount)} / ${fmtNum(r.dirCount)}</strong></div>
          <div class="cell"><small>Engine</small><strong>${esc(r.engine || '')}</strong></div>
        </div>
        <p id="analyzeSummary" class="sub" style="color:var(--muted)">
          ${fmtBytes(r.totalBytes)} in ${fmtNum(r.fileCount)} files.
          ${r.errors ? fmtNum(r.errors) + ' unreadable item(s) were skipped and counted. ' : ''}
          ${r.symlinks ? fmtNum(r.symlinks) + ' symbolic link(s) were not followed. ' : ''}
          ${r.truncated ? 'The scan reached its file cap, so totals are a lower bound. ' : ''}</p>
        <h2 class="section-title">Top-level folders</h2>
        <div class="card">${treemapHtml(r.topLevel || [])}
          ${(r.topLevel || []).slice(0, 12).map(f => `
            <div class="bar-row"><div class="name">${esc(f.label)}</div>
            ${meter(r.totalBytes ? 100 * f.bytes / r.totalBytes : 0)}
            <div style="text-align:right"><b>${fmtBytes(f.bytes)}</b></div></div>`).join('')}</div>
        <h2 class="section-title">Largest folders</h2>
        <div class="card">${(r.largestFolders || []).slice(0, 15).map(f => `
          <div class="item"><label><span class="mono" style="word-break:break-all">${esc(f.path)}</span></label>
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
            <span class="sub" style="color:var(--muted)">· ${fmtNum(c.files)} files</span></div>
          ${meter(r.totalBytes ? 100 * c.bytes / r.totalBytes : 0)}
          <div style="text-align:right"><b>${fmtBytes(c.bytes)}</b></div></div>`).join('')}
          <p class="sub" style="color:var(--muted)">Top extensions:
          ${(r.byExtension || []).slice(0, 10).map(x =>
            `${esc(x.label)} ${fmtBytes(x.bytes)}`).join(' · ')}</p></div>
      </div>`;
      bindReveal($('#analyzeOut'));
      $('#analyzeStatus').textContent = 'Scan complete.';
    } catch (e) {
      toast(cleanErr(e));
      $('#analyzeStatus').textContent = '';
    } finally {
      jobRunning = false;
      if (off) off();
      const btn = $('#analyzeBtn');
      if (btn) { btn.disabled = false; $('#analyzeCancel').hidden = true;
        const p = $('#analyzeProgress'); if (p) p.hidden = true; }
    }
  };
}

function viewDuplicates() {
  $('#content').innerHTML = `
    <div class="card"><h3 style="color:var(--text);font-size:17px">Find identical files</h3>
    <p class="sub" style="color:var(--muted)">Files of equal size are hashed with SHA-256;
    only identical hashes are grouped. Nothing is deleted automatically. You may reveal a
    file, or move one specific copy to the trash after confirming that exact file.</p>
    ${jobToolbar('dupes', `<label>Minimum size <select id="dupesMin">
      <option value="1024">1 KB</option><option value="102400">100 KB</option>
      <option value="1048576">1 MB</option></select></label>`)}</div>
    <div id="dupesOut"></div>`;
  let off = null;
  $('#dupesCancel').onclick = () => api.cancel();
  $('#dupesBtn').onclick = async () => {
    if (jobRunning) return;
    jobRunning = true;
    $('#dupesBtn').disabled = true;
    $('#dupesCancel').hidden = false;
    $('#dupesStatus').textContent = 'Scanning…';
    off = wireProgress('dupes');
    try {
      const r = await api.dupes($('#dupesMode').value, Number($('#dupesMin').value));
      if (current !== 'duplicates') return;
      if (r.cancelledPick) { $('#dupesStatus').textContent = 'Folder choice cancelled.'; return; }
      if (r.cancelled) {
        $('#dupesOut').innerHTML = `<div class="card" style="margin-top:16px">
          <p style="margin:0">Scan cancelled. Nothing was changed.</p></div>`;
        return;
      }
      $('#dupesOut').innerHTML = `<div id="dupesResult">
        <div class="kv">
          <div class="cell"><small>Folder</small><strong style="font-size:14px">${esc(r.root)}</strong></div>
          <div class="cell"><small>Duplicate groups</small><strong>${fmtNum((r.groups || []).length)}</strong></div>
          <div class="cell"><small>Reclaimable (keeping one copy)</small><strong>${fmtBytes(r.reclaimable || 0)}</strong></div>
          <div class="cell"><small>Engine</small><strong>${esc(r.engine || '')}</strong></div>
        </div>
        <p id="dupesSummary" class="sub" style="color:var(--muted)">
          ${fmtNum(r.scanned)} files at or above the minimum size, ${fmtNum(r.hashed)} hashed
          (${fmtBytes(r.hashedBytes || 0)}).
          ${r.errors ? fmtNum(r.errors) + ' unreadable item(s) were skipped. ' : ''}
          ${r.truncated ? 'A safety cap was reached, so results may be incomplete. ' : ''}</p>
        <div class="card">${(r.groups || []).map(g => `
          <div class="dupe-group"><h4>${fmtNum(g.count)} identical copies · ${fmtBytes(g.size)} each ·
            reclaimable ${fmtBytes(g.reclaimable)}</h4>
            <div class="sub mono" style="color:var(--muted);font-size:12px;word-break:break-all">SHA-256 ${esc(g.hash)}</div>
            ${g.paths.map(p => `<div class="dupe-path"><span class="mono">${esc(p)}</span>
              ${revealBtn(p)}
              <button class="btn ghost small" data-trash-dupe="${esc(p)}">Move to trash…</button>
            </div>`).join('')}
          </div>`).join('') || '<div class="empty">No duplicates found at this minimum size.</div>'}</div>
      </div>`;
      bindReveal($('#dupesOut'));
      document.querySelectorAll('[data-trash-dupe]').forEach(b => b.onclick = async () => {
        const p = b.dataset.trashDupe;
        const ok = await confirmModal('Move this copy to trash?',
          `<p>Move exactly this file to the trash?</p><div class="list mono" style="word-break:break-all">${esc(p)}</div>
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
      jobRunning = false;
      if (off) off();
      const btn = $('#dupesBtn');
      if (btn) { btn.disabled = false; $('#dupesCancel').hidden = true;
        const p = $('#dupesProgress'); if (p) p.hidden = true; }
    }
  };
}

async function viewCleanup() {
  loading('Scanning cache, thumbnails, and trash (dry-run preview)…');
  try {
    cleanupData = await api.cleanupScan();
    if (current !== 'cleanup') return;
    renderCleanup();
  } catch (e) {
    $('#content').innerHTML = `<div class="empty">${esc(cleanErr(e))}</div>`;
  }
}
function renderCleanup() {
  const d = cleanupData;
  $('#content').innerHTML = `
    <div class="toolbar">
      <span class="sub" style="color:var(--muted)">Dry-run preview. Select items, review the
      exact list, then confirm. Only allowlisted cache and trash paths can be removed.</span>
      <span class="spacer"></span>
      <button class="btn ghost" id="emptyTrashBtn" ${d.trashCount ? '' : 'disabled'}>Empty trash…</button>
      <button class="btn danger" id="cleanBtn">Clean selected…</button>
    </div>
    ${d.categories.map(c => `<div class="card cat">
      <div class="cat-head"><div><h3>${esc(c.title)}</h3><p>${esc(c.description)}</p></div>
      <div class="bytes">${fmtBytes(c.bytes)}</div></div>
      ${c.items.length ? c.items.map(i => `<div class="item">
        <input type="checkbox" data-clean-path="${esc(i.path)}" data-clean-label="${esc(i.label)}"
          data-clean-bytes="${i.bytes}" aria-label="Select ${esc(i.label)}">
        <label><b>${esc(i.label)}</b><span class="path">${esc(i.path)} · ${fmtNum(i.files)} file(s)</span></label>
        <span class="size">${fmtBytes(i.bytes)}</span></div>`).join('')
        : '<div class="empty" style="padding:20px">Nothing here.</div>'}
    </div>`).join('')}`;
  const runPlan = async items => {
    if (!items.length) { toast('Select at least one item first.'); return; }
    let plan;
    try { plan = await api.cleanupPlan(items); }
    catch (e) { toast(cleanErr(e)); return; }
    const ok = await confirmModal('Confirm exact cleanup list',
      `<p>Permanently remove these ${fmtNum(plan.count)} item(s), freeing about
       <b>${fmtBytes(plan.bytes)}</b>? This cannot be undone. The plan expires in five minutes.</p>
       <div class="list">${plan.items.map(i =>
         `<div>${esc(i.label)} — ${fmtBytes(i.bytes)}<br>
          <span style="color:var(--muted)">${esc(i.path)}</span></div>`).join('')}</div>`,
      'Remove these items', true);
    if (!ok) { toast('Cleanup cancelled. Nothing was removed.'); return; }
    try {
      const r = await api.cleanupExecute(plan.planId);
      const failed = r.results.filter(x => !x.ok);
      toast(failed.length
        ? `Freed about ${fmtBytes(r.freed)}; ${failed.length} item(s) failed: ${failed[0].error}`
        : `Cleanup complete. Freed about ${fmtBytes(r.freed)}.`);
      viewCleanup();
    } catch (e) { toast(cleanErr(e)); }
  };
  $('#cleanBtn').onclick = () => runPlan(
    [...document.querySelectorAll('[data-clean-path]:checked')].map(cb => ({
      path: cb.dataset.cleanPath, label: cb.dataset.cleanLabel,
      bytes: Number(cb.dataset.cleanBytes) || 0 })));
  const trashBtn = $('#emptyTrashBtn');
  if (trashBtn) trashBtn.onclick = () => {
    const trashCat = d.categories.find(c => c.id === 'trash');
    runPlan((trashCat ? trashCat.items : []).map(i =>
      ({ path: i.path, label: i.label, bytes: i.bytes })));
  };
}

function viewBenchmark() {
  $('#content').innerHTML = `
    <div class="card"><h3 style="color:var(--text);font-size:17px">Sequential disk benchmark</h3>
    <p class="sub" style="color:var(--muted)">Writes and reads back a temporary file in your
    home folder, then deletes it — including on cancel. Read speed includes the operating
    system page cache, so both numbers are indicative, not laboratory measurements.</p>
    <div class="toolbar">
      <button class="btn" id="benchBtn">Run benchmark</button>
      <button class="btn danger" id="benchCancel" hidden>Cancel</button>
      <span class="spacer"></span><span class="sub" style="color:var(--muted)" id="benchStatus"></span>
    </div>
    <div class="progress-wrap" id="benchProgress" hidden>
      <div class="progress-track"><i id="benchBar"></i></div>
      <div class="progress-label" id="benchProgressLabel"></div></div>
    <div id="benchOut"></div></div>`;
  let off = null;
  $('#benchCancel').onclick = () => api.cancel();
  $('#benchBtn').onclick = async () => {
    if (jobRunning) return;
    jobRunning = true;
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
        ? `<p id="benchResult" style="margin-top:14px">Benchmark cancelled. The temporary file was deleted.</p>`
        : `<div id="benchResult" class="kv">
            <div class="cell"><small>Test file</small><strong>${fmtBytes(r.bytes)}</strong></div>
            <div class="cell"><small>Sequential write</small><strong>${r.writeMBs.toLocaleString('en-US')} MB/s</strong></div>
            <div class="cell"><small>Sequential read (cached)</small><strong>${r.readMBs.toLocaleString('en-US')} MB/s</strong></div>
          </div><p class="sub" style="color:var(--muted)">${esc(r.note)}</p>`;
      $('#benchStatus').textContent = r.cancelled ? 'Cancelled.' : 'Complete.';
    } catch (e) {
      toast(cleanErr(e));
      $('#benchStatus').textContent = '';
    } finally {
      jobRunning = false;
      if (off) off();
      const btn = $('#benchBtn');
      if (btn) { btn.disabled = false; $('#benchCancel').hidden = true;
        const p = $('#benchProgress'); if (p) p.hidden = true; }
    }
  };
}

function viewGuide() {
  $('#content').innerHTML = `<div class="card guide">${window.DF_GUIDE.map(([t, b]) =>
    `<h3>${esc(t)}</h3><p>${esc(b)}</p>`).join('')}</div>`;
}
function viewSupport() {
  $('#content').innerHTML = `<div class="card guide">
    <h3 style="margin-top:0">DiskForge by A.R.J</h3>
    <p>DiskForge is free to use. A paid Pro path and a sponsor path are prepared in the
    architecture — feature entitlements, license-key activation, sponsor links, and a crypto
    payment gateway — but none of them is active yet. No checkout, wallet address, or license
    activation exists until A.R.J publishes official details, and DiskForge will never invent
    one. The free version is complete for storage analysis, duplicate finding, safe cleanup,
    and benchmarking.</p>
    <h3>Pro (prepared, not active)</h3>
    <p>Planned Pro capabilities will be announced with the official release. Until then every
    feature in this build is available without payment or an account.</p>
    <h3>Sponsor (prepared, not active)</h3>
    <p>Sponsor details will be published only through the official GitHub account:
    https://github.com/ARJ-CODEX</p>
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
$('#refreshBtn').onclick = () => show(current, false);
const motionBox = $('#reduceMotion');
if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
  motionBox.checked = true; document.body.classList.add('reduced-motion');
}
motionBox.onchange = () => document.body.classList.toggle('reduced-motion', motionBox.checked);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { $('#drawer').classList.remove('open'); $('#scrim').hidden = true; }
});
show('overview', false);
