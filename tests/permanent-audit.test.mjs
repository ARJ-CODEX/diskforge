import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

import os from 'node:os';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
test('permanent audit: claim taken synchronously before any await', () => {
  const main = read('main.js');
  const start = main.slice(main.indexOf('async function startJob('), main.indexOf('async function startJobClaimed'));
  assert.match(start, /activeJob = claim/);
  assert.doesNotMatch(start, /await resolveScanRoot/, 'dialog await must be after the claim');
  assert.match(main, /withDiskClaim\('cleanup'/);
  assert.match(main, /withDiskClaim\('mount'/);
  assert.match(main, /withDiskClaim\('trash-duplicate'/);
  assert.match(main, /totalDisks: allDisks\.length/);
});
test('permanent audit: duplicate groups cap is flagged, reclaimable covers all groups', async () => {
  const scan = require('../scan.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diskforge-dupes-'));
  try {
    for (let i = 0; i < 205; i++) {
      const body = Buffer.alloc(2048, i % 251); body.writeUInt32LE(i, 0);
      fs.writeFileSync(path.join(dir, `a${i}.bin`), body);
      fs.writeFileSync(path.join(dir, `b${i}.bin`), body);
    }
    const r = await scan.findDuplicates(dir, { minSize: 1024, token: { cancelled: false }, onProgress: () => {} });
    assert.equal(r.totalGroups, 205);
    assert.equal(r.groups.length, 200);
    assert.equal(r.groupsTruncated, true);
    assert.ok(r.reclaimable >= 205 * 2048, 'reclaimable must cover truncated groups too');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
