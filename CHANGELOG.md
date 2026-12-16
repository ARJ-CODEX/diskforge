# Changelog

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
