// DiskForge Rust-vs-Node measurement by A.R.J.
// Usage: node tools/bench.mjs <dir> [runs]
// Compares analyze + duplicate results for identical output, times both.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scan = require('../scan.js');
const root = process.argv[2];
const runs = Number(process.argv[3]) || 3;
if (!root) { console.error('usage: bench.mjs <dir> [runs]'); process.exit(2); }
const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'diskforge-scan');

function runRust(args) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (r.status !== 0) throw new Error('rust failed: ' + r.stderr);
  const lines = r.stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { ms, result: lines.find(l => l.type === 'result') };
}
const time = async fn => {
  const t0 = process.hrtime.bigint();
  const result = await fn();
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, result };
};

const out = { root, runs, analyze: { rust: [], node: [] }, dupes: { rust: [], node: [] } };
let rustA, nodeA, rustD, nodeD;
for (let i = 0; i < runs; i++) {
  const ra = runRust(['analyze', root, '300000']);
  out.analyze.rust.push(Math.round(ra.ms)); rustA = ra.result;
  const na = await time(() => scan.analyze(root));
  out.analyze.node.push(Math.round(na.ms)); nodeA = na.result;
  const rd = runRust(['dupes', root, '1024', '200000']);
  out.dupes.rust.push(Math.round(rd.ms)); rustD = rd.result;
  const nd = await time(() => scan.findDuplicates(root, { minSize: 1024 }));
  out.dupes.node.push(Math.round(nd.ms)); nodeD = nd.result;
}
out.analyze.identicalTotals = rustA.totalBytes === nodeA.totalBytes &&
  rustA.fileCount === nodeA.fileCount;
out.analyze.totals = { bytes: rustA.totalBytes, files: rustA.fileCount,
  nodeBytes: nodeA.totalBytes, nodeFiles: nodeA.fileCount };
const groupKey = g => g.hash + ':' + [...g.paths].sort().join('|');
out.dupes.identicalGroups = JSON.stringify(rustD.groups.map(groupKey).sort()) ===
  JSON.stringify(nodeD.groups.map(groupKey).sort());
out.dupes.groups = rustD.groups.length;
out.dupes.reclaimable = rustD.reclaimable;
console.log(JSON.stringify(out, null, 2));
if (!out.analyze.identicalTotals || !out.dupes.identicalGroups) process.exit(1);
