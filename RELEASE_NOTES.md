# DiskForge 1.0.0 — Release Notes

Owner: A.R.J  
Official GitHub: https://github.com/ARJ-CODEX

Native Ubuntu/Linux desktop application (AppImage and .deb, x86_64) for
storage analysis, duplicate finding, safe cleanup, and drive health.
Fully offline. Builds are unsigned; no trusted Linux signing identity is
claimed. Verify downloads against `SHA256SUMS`.

## Included

- Filesystem overview: type, total/used/free, use percentage, inode usage.
- Block devices and partitions: model, size, media type, transport,
  filesystem, label, mount point.
- SMART health where `smartctl` is installed and returns data; honest
  absence messaging otherwise, with no estimated values.
- Space analyzer: treemap, largest folders/files, old large files, file-type
  breakdown. Bundled Rust scanner with identical Node fallback; progress,
  caps, cancellation, symlink-loop safety, counted permission errors.
- SHA-256 duplicate finder: nothing auto-deleted; single-copy move to trash
  with exact confirmation.
- Preview-first cleanup of application cache, thumbnail cache, and trash:
  allowlisted paths only, symbolic links refused, exact-item confirmation,
  five-minute expiring plans. Trash emptying uses the same flow.
- Removable-media mount/unmount via `udisksctl` with confirmation where
  available; system disks are never touched.
- Sequential benchmark on a temporary file, always deleted afterwards, with
  the page-cache caveat stated.
- Complete in-app guide and `GUIDE.md`, hamburger menu, Back navigation,
  reduced-motion support, readable typography, no horizontal overflow.

## Verification performed

- Unit and static tests (12 tests) passed three consecutive runs, including
  hostile paths, traversal, symlink handling, parser fixtures, and
  Rust/Node result identity.
- Rust helper unit tests passed, including SHA-256 standard vectors.
- Rust vs Node measured on a seeded 6,011-file tree: identical totals and
  duplicate groups; Rust about 4–25x faster for analysis and 10–28x for
  duplicates. See `docs/RUST_ASSESSMENT.md`.
- GUI simulation under Xvfb on a seeded home (6,000 files, exact duplicates,
  sparse and old large files, unicode names, symlink loops): analyzer,
  duplicates, cleanup cancel-then-confirm, benchmark with temporary-file
  cleanup, guide/support navigation, and overflow checks all passed.
- Packaged AppImage smoke-tested after build.

## Honest limits

- SMART reading and removable-media mounting depend on `smartctl` /
  `udisksctl` being installed and, for SMART, usually on administrator
  rights. Neither tool was present in the build environment, so those paths
  are verified by parser tests and absence handling; live-hardware
  verification is still owed.
- Benchmark read speed includes the operating system page cache.
- Sizes are apparent file sizes, so sparse files count at full size.
- Pro and sponsor paths are prepared placeholders only: no checkout, wallet,
  or license activation is active.

## License

Proprietary A.R.J License.
