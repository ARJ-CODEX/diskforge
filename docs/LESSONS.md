# Lessons — DiskForge

Owner: A.R.J. Recorded 2026-12-16 during the first build.

## Reused patterns that worked

- Preview-first cleanup with an allowlist, exact-item confirmation, a
  five-minute expiring plan token, and symlink refusal at removal time
  (carried over from the earlier FORGE system/privacy tools) mapped directly
  onto cache/thumbnail/trash cleanup and trash emptying.
- Rust scanner plus identical Node fallback, with a seeded-tree benchmark
  asserting byte-identical totals and identical duplicate hashes before
  shipping the helper (see `RUST_ASSESSMENT.md`).
- Sandboxed renderer, context isolation, `connect-src 'none'`, spawn with
  argument arrays only, and a file-URL sender guard on every IPC channel.

## Mistakes and fixes

- **Seed tree in `/tmp` ran out of space.** `/tmp` here is a 512 MB tmpfs; two
  seeded homes (about 262 MB apparent each, including a sparse file) filled
  it and the seed failed with `ENOSPC`. Fix: seed simulation homes on the
  workspace filesystem and delete them after the run. Lesson: check where a
  seeded tree lands before generating hundreds of megabytes.
- **Copying `node_modules` nested it.** Copying onto an existing destination
  produced `node_modules/node_modules` (744 MB) and ownership-preservation
  errors. Fix: remove the nested copy; verify the Electron binary runs.
  Lesson: copy into a non-existent destination or use `cp -a src/. dest/`.
- **GUI simulation killed under memory pressure.** The first Xvfb simulation
  was SIGKILLed while other heavy work shared the machine (about 1.2 GB
  available). Fix: retry with `--disable-gpu --disable-dev-shm-usage`; the
  full simulation then passed. Lesson: a killed smoke run is an environment
  signal first, not automatically an app bug — but always re-run to a clean
  result before claiming success.
- **Overview hero wrapped awkwardly.** A long home path forced the hero text
  below the usage ring. Fix: `flex:1 1 260px; min-width:0` so the text block
  can shrink instead of wrapping the whole row. Lesson: test with long paths,
  not just short labels.

## Honest limits found while building

- SMART and removable-media mounting depend on `smartctl` / `udisksctl`
  being installed; neither was present in the build environment, so both
  paths are verified by parser unit tests and honest absence messaging, not
  by live hardware. Real-device verification is still owed.
- Benchmark read speed includes the page cache; the app states this instead
  of presenting laboratory numbers.
- Apparent file size (not allocated blocks) is reported, so sparse files
  count at full size; this matches the analyzer's "where would space go"
  purpose and is consistent between Rust and Node.

## Back law (2026-12-17)

- **Lesson:** DiskForge closed its window with no Stay/Exit question, so a stray
  close could discard unsaved work or stop a running operation silently, and
  child-process cleanup on quit was fire-and-forget.
- **Fix:** the main process intercepts window `close` (`back-law.js`),
  asks Stay / Exit (stronger wording when the renderer reports unsaved
  changes or running work, or the main process knows work is running), and
  after a confirmed Exit runs cleanup and awaits it (SIGTERM, bounded wait,
  then SIGKILL for survivors) so no zombie/orphaned processes remain.
  Internal Back/navigation is immediate unless unsaved data or a running
  operation would be lost. Smoke/simulation runs bypass the prompt.
- **Reuse:** keep the renderer dirty/running report honest whenever a new
  editor or long operation is added, and cover the guard with
  `tests/back-law.test.mjs`.

## GameBoost-pattern audit (2026-12-17)

- **Spawn settle/kill:** `run()` and `runScanner()` settled only on
  `close` and timeout/cancel/quit signalled only the direct child, so a
  grandchild inheriting the pipe could hang a scan and survive as an
  orphan. Fix: `detached: true` process groups, `killChildTree` group
  kill, `watchChildExit` exit-grace settle, hard settle after timeout.
- **CSP inline styles:** 47 inline `style="…"` attributes in `innerHTML`
  were blocked by `style-src 'self'`: usage meters rendered at 100%,
  treemap cells had no position/size/background, device depth padding
  and static layout styles were dropped. Dynamic values now travel in
  data attributes and are applied through CSSOM by
  `applyDynamicStyles`; static styles became utility classes in
  `style.css`. CSP was not weakened. Verified in Electron by computed
  style (meter, treemap geometry, and background exact).
- **Path guard:** lexical `path.resolve` checks plus a final `lstat`
  cannot see symlinked intermediate directories. Cleanup execution now
  `realpath`s the target and re-runs the allowlist check against the
  real home; scan roots are resolved and re-checked against
  `/proc`/`/sys`/`/dev` before scanning the real path; reveal and
  trash-duplicate re-check the real path too.
- **Checked, not present:** no crash-recovery journal or auto-revert
  timer; duplicate hashing and benchmark reading cover every item/byte,
  with no first-item-only verification sampling.

## Visual overflow audit (2026-12-17)
- **Bug:** long mount/filesystem strings in overview card subtitles
  overflowed their cards at every size (`.card .sub` had no overflow-wrap).
- **Fix:** subtitles/headings/big numbers `overflow-wrap:anywhere` with
  tabular numbers, `.card{min-width:0}`, grid tracks
  `minmax(min(230px,100%),1fr)`, bar-row columns `minmax(0,...)`, flex
  children shrinkable. Regression harness: `tools/ui-overflow.js` +
  `tools/ui-overflow-stub.js` (hostile mounts/paths/huge bytes), every
  view incl. analyzer/duplicates/cleanup/benchmark results at
  800x600/1024x768/1280x800 plus 22px root font; failure screenshots under
  `desktop-overflow-audit-2026-12-17-shots/diskforge/`.

## Permanent-test audit (2026-12-17, group C)

- **Claim-after-await race:** `startJob`/`benchmark` checked `activeJob`,
  then awaited (folder dialog/lstat/statfs), then assigned it — two
  concurrent calls both passed. Fix: claim synchronously before any
  await. Cleanup, mount and trash-duplicate now share the same claim
  (previously they could run during a scan or each other), taken before
  the cleanup plan is consumed.
- **Silent caps:** SMART checked only 8 disks with no note (now
  `totalDisks`/`truncated` + UI note); duplicate groups capped at 200
  and reclaimable was computed from the capped list, underreporting.
  Now `totalGroups`/`groupsTruncated` and reclaimable covers all
  groups (regression test with 205 real duplicate groups).

## Self bug-hunt before reviewer (2026-12-25)

- **Depth cap was silent:** folders deeper than 40 levels were omitted with
  `truncated:false` in both engines. Now flagged truncated in Node and Rust.
- **Hard links double-counted:** analyze/dirSize counted each link at full
  size and the duplicate finder reported hard links as reclaimable copies.
  Both engines now dedupe by device+inode.
- **Path is not identity:** cleanup plans trusted renderer byte counts and
  duplicate-trash trusted the path alone. Plans now recompute sizes from
  disk, dedupe ancestors/descendants, and pin device+inode; duplicate-trash
  re-verifies size+SHA-256 and a surviving sibling copy.
- **Stale device list:** mount/SMART acted on the last `lsblk` result;
  device paths are reused, so both refresh first. A removable-flagged
  device mounted at a system location (e.g. `/var`) is never eligible.
- **Symlinked cleanup roots:** `~/.cache` replaced by a link listed and
  sized outside items in the preview. Preview roots must resolve inside
  the real allowlist; `dirSize`/Rust `sizes` refuse a symlinked root.
- **Rust/Node divergence:** Rust dupes omitted `totalGroups`/
  `groupsTruncated`, so the 200-group cap was silent on the primary engine.
- **Renderer races:** async view results could land on a later visit to the
  same view or hijack navigation after cleanup/mount; a second confirm
  modal orphaned the first promise; refresh mid-job wiped Cancel. Fixed
  with a view generation token, single-instance modal, and job-aware
  toolbar/refresh. Cleanup selections, folder choices, and the
  reduce-motion setting now survive navigation/restart.
- **Benchmark:** partial `FileHandle.write` results were ignored and the
  handle leaked on cancel/error; stale temp files are swept at startup.
- Repo hygiene: `package-lock.json` and CI (`npm ci` + test) added,
  `.gitignore` covers `release/` and build scratch, Cargo version aligned
  to the app version.
