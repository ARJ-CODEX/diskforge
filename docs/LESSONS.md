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
