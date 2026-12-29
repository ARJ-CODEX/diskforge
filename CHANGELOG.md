# Changelog

## 1.1.3 — 2026-12-29

- Fixed Linux `.deb` install permissions: installed directories are now 755, files 644 and executables 755, so normal (non-root) users can launch DiskForge without "Permission denied".

## 1.1.2

- Filesystem listing probes each mount separately with a short timeout,
  so one hung NFS/CIFS mount cannot stall or sink the whole overview;
  a mount that does not answer in time is omitted.
- Read-only filesystems (ISO9660/UDF/squashfs/erofs images and mounts
  with the ro option, read from mountinfo) no longer raise permanent
  low-space alerts and are excluded from usage history/trends.
- Rust helper rebuilt from current source; Cargo.lock version aligned
  with the app version.

## 1.1.1

- Cleanup safety: an item that is or contains a nested or bind mount is
  never listed, planned, or removed, so another filesystem's contents
  cannot be deleted as cache.
- Usage snapshots keep their original timestamp when refreshed within
  six hours, so history and trends actually accumulate.
- Analyzing the filesystem root now credits top-level folders, so the
  treemap is populated for `/` in the Node engine too.
- Filesystems mounted under `/run/media/<user>/...` are listed again;
  only removable/hotplug media in a per-device subdirectory of
  `/media`, `/run/media`, or `/mnt` can be unmounted here (never a bare
  mount root or a non-removable `/mnt` disk).
- Fixed a dangling CSS selector that hid the alert-card styling unless
  the drawer was open.

## 1.1.0

- Insights view: per-filesystem usage history (snapshot refreshed at most
  every six hours, kept 400 days locally), trend line, 7/30-day change,
  growth per day, 30/90-day projection, estimated fill date, and a
  confidence label. Insufficient history says so instead of estimating.
- Low-space alerts: configurable warning/critical percentages and optional
  minimum-free threshold, inode pressure included, banner in Overview and
  Insights, and desktop notifications once per crossing or escalation.
- Exportable storage report: CSV and JSON through a save dialog
  (formula-injection-safe CSV), plus printing from Insights.
- Finders: empty folders, broken symbolic links, and largest files by
  size × age, with exact preview and re-verified move-to-trash.
- Existing settings and user data are preserved. You can support A.R.J
  voluntarily through the coffee icon in the app, which opens the official
  donate page: https://arj-donate.pages.dev. No feature is locked behind a
  donation.
- Unsigned Linux x86_64 AppImage and .deb; verify the SHA-256 checksums.

## 1.0.5

- Removed the former credit text from the interface. The three circular A.R.J link icons (GitHub, A.R.J apps home, and the coffee donate icon) and © A.R.J remain in the menu footer, with no bottom footer bar.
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

- Initial release.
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
