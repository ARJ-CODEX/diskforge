# Changelog

## 1.0.5

- Removed the "By A.R.J" credit text from the interface. The three circular A.R.J link icons (GitHub, A.R.J apps home, and the coffee donate icon) and © A.R.J remain in the menu footer, with no bottom footer bar.
- Existing settings and user data are preserved. You can support A.R.J voluntarily through the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. No feature is locked behind a donation.
- Unsigned Linux x86_64 AppImage and .deb; verify the SHA-256 checksums.

## 1.0.4

- A.R.J links update: three circular icons (GitHub, A.R.J apps home,
  and the coffee donate icon) now sit in the menu footer above
  © A.R.J, with no bottom footer bar. You can support A.R.J voluntarily through the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. No feature is locked behind a donation.
- Unsigned Linux x86_64 AppImage and .deb; verify the SHA-256 checksums.

## 1.0.3 — 2026-12-26

- Tool and scanner output is decoded with a streaming UTF-8 decoder, so multi-byte characters in mount points, labels, model names, and file paths are never corrupted when split across pipe chunks; a final unterminated scanner record is parsed instead of dropped.
- Cleanup, duplicate-trash, and mount/unmount actions re-validate identity (device/inode and real path) at execute time, refuse symlinks and mounted filesystems, and report partial data instead of looking complete.
- Output caps are counted in bytes, and truncated or partial results are disclosed in the interface and exports.

## 1.0.2 — 2026-12-18

- Scrollability fix (2026-12-18 scroll audit): the navigation drawer now scrolls vertically, so every menu item stays reachable in short windows and at larger font sizes.
- Unsigned Linux x86_64 AppImage and .deb; verify the SHA-256 checksums.

## 1.0.1

- Back law: closing the DiskForge window now asks Stay / Exit first, with
  stronger wording when unsaved changes or a running operation would be
  lost. Internal Back/navigation stays immediate unless unsaved data or a
  running operation is at stake, then it asks with clear options.
- Confirmed exit runs cleanup and waits for helper processes to end, so
  no zombie or orphaned processes remain. Saved data/config preserved.
- Unsigned Linux x86_64 AppImage and .deb; verify the SHA-256 checksums.

- Permanent-test audit: jobs claim synchronously before any await, cleanup/mount/duplicate actions share the claim, and SMART/duplicate caps report truncation with reclaimable space computed over all groups.

## 1.0.0

- Initial release by A.R.J.
- Filesystem overview with type, total/used/free, use percentage, and inode
  usage.
- Block devices and partitions with model, size, media type, transport,
  filesystem, label, and mount point.
- SMART drive health where `smartctl` is installed and returns data, with
  honest absence messaging otherwise.
- Space analyzer with treemap, largest folders/files, old large files, and
  file-type breakdown; bundled Rust scanner with identical Node fallback,
  progress, caps, and cancellation.
- SHA-256 duplicate finder; nothing auto-deleted, single-copy move to trash
  with exact confirmation.
- Preview-first safe cleanup of cache, thumbnails, and trash with allowlisted
  paths, symlink refusal, exact-item confirmation, and expiring plans.
- Removable-media mount/unmount via `udisksctl` with confirmation where
  available.
- Sequential disk benchmark on a temporary file with page-cache caveat.
- Complete in-app guide, hamburger menu, Back navigation, reduced-motion
  support, offline operation.
