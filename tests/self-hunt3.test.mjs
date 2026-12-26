import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');

// M1 (fresh2 blocker): tool output decoded chunk by chunk with String(chunk)
// corrupts any multi-byte UTF-8 character split across pipe chunks into
// U+FFFD. run() (df/lsblk/smartctl/sizes) and runScanner() (Rust JSON lines
// carrying file paths) now accumulate through core.createUtf8Decoder().

const SAMPLE = 'mount=/media/کاربر/دیسک 📀 label=café — naïve €100 ✓ 日本語';

test('hunt3: UTF-8 split at every byte offset round-trips exactly', () => {
  const bytes = Buffer.from(SAMPLE, 'utf8');
  for (let cut = 1; cut < bytes.length; cut++) {
    const dec = core.createUtf8Decoder();
    const out = dec.push(bytes.subarray(0, cut)) + dec.push(bytes.subarray(cut)) + dec.end();
    assert.equal(out, SAMPLE, 'split at byte ' + cut);
  }
});

test('hunt3: UTF-8 fed one byte at a time round-trips exactly', () => {
  const bytes = Buffer.from(SAMPLE, 'utf8');
  const dec = core.createUtf8Decoder();
  let out = '';
  for (const b of bytes) out += dec.push(Buffer.from([b]));
  out += dec.end();
  assert.equal(out, SAMPLE);
});

test('hunt3: invalid bytes become U+FFFD, never throw', () => {
  const dec = core.createUtf8Decoder();
  let out = '';
  assert.doesNotThrow(() => {
    out += dec.push(Buffer.from([0x61, 0xff, 0xfe, 0x62]));
    out += dec.push(Buffer.from([0xc3])); // truncated 2-byte sequence
    out += dec.end();
  });
  assert.ok(out.startsWith('a'), JSON.stringify(out));
  assert.ok(out.includes('b'), JSON.stringify(out));
  assert.ok(out.includes('\uFFFD'), JSON.stringify(out));
});

test('hunt3: real pipe chunks through the decoder keep paths intact', async () => {
  // A child writes a JSON line with a multi-byte path in small pieces with
  // delays, so the parent really receives split chunks like runScanner().
  const line = JSON.stringify({ type: 'result', root: '/home/کاربر/📀دیسک', bytes: 42 });
  const script = 'const b=Buffer.from(process.argv[1],"utf8");let i=0;' +
    'const t=setInterval(()=>{if(i>=b.length){clearInterval(t);process.stdout.write("\\n");return;}' +
    'process.stdout.write(b.subarray(i,i+3));i+=3;},1);';
  const child = spawn(process.execPath, ['-e', script, line],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const dec = core.createUtf8Decoder();
  let buffer = '';
  for await (const d of child.stdout) buffer += dec.push(d);
  buffer += dec.end();
  assert.equal(buffer, line + '\n');
  assert.equal(JSON.parse(buffer).root, '/home/کاربر/📀دیسک');
});

test('hunt3: main accumulates tool output only through the decoder', () => {
  assert.match(main, /core\.createUtf8Decoder\(\)/);
  assert.doesNotMatch(main, /out \+= String\(d\)/);
  assert.doesNotMatch(main, /err \+= String\(d\)/);
  assert.doesNotMatch(main, /buffer \+= d;/);
});
