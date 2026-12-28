# DiskForge 1.1.2

Hung-mount and read-only correctness update. Native Linux desktop
application: AppImage and .deb (x64), unsigned; verify downloads
against SHA256SUMS.

- One hung network mount (NFS/CIFS) no longer stalls the filesystem
  overview: mounts are probed separately with a short timeout.
- Read-only ISO/UDF/squashfs images and ro mounts no longer raise
  permanent low-space alerts or fill the usage history.
- Existing settings and user data are preserved. You can support A.R.J
  voluntarily through the coffee icon in the app, which opens the
  official donate page: https://arj-donate.pages.dev. No feature is
  locked behind a donation.

## Assets

- `DiskForge-1.1.2-linux-x86_64.AppImage`
- `DiskForge-1.1.2-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS` — verify downloads against these checksums.

---

# DiskForge 1.1.1

Safety and correctness update on top of the insights release. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Usage history per filesystem with trend, 7/30-day change, growth per
  day, 30/90-day projection, estimated fill date, and confidence label.
- Configurable low-space alerts (percentages, minimum free, inodes) with
  desktop notifications once per crossing or escalation.
- Exportable storage report as CSV or JSON, plus printing.
- Empty-folder, broken-link, and largest-by-age finders with exact
  preview and re-verified move-to-trash.
- Existing settings and user data are preserved. You can support A.R.J
  voluntarily through the coffee icon in the app, which opens the official
  donate page: https://arj-donate.pages.dev. No feature is locked behind a
  donation.

## Assets

- `DiskForge-1.1.1-linux-x86_64.AppImage`
- `DiskForge-1.1.1-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS` — verify downloads against these checksums.

---

# DiskForge 1.0.5

Credit-text update. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Removed the former credit text from the interface. The three
  circular A.R.J link icons (GitHub, A.R.J apps home, and the coffee
  donate icon) and © A.R.J remain in the menu footer, with no bottom
  footer bar. Existing settings and user data are preserved.
- You can support A.R.J voluntarily through the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. No feature is locked behind a donation.

## Assets

- `DiskForge-1.0.5-linux-x86_64.AppImage`
- `DiskForge-1.0.5-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS` — verify downloads against these checksums.

---

# DiskForge 1.0.4

A.R.J links update. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Three circular A.R.J link icons (GitHub, A.R.J apps home, and the
  coffee donate icon) now sit in the menu footer above © A.R.J,
  with no bottom footer bar. Existing settings and user data are
  preserved.
- You can support A.R.J voluntarily through the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. No feature is locked behind a donation.

## Assets

- `DiskForge-1.0.4-linux-x86_64.AppImage`
- `DiskForge-1.0.4-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS` — verify downloads against these checksums.

---

# DiskForge 1.0.3

Hardening release. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Tool and scanner output is decoded with a streaming UTF-8 decoder, so multi-byte characters in mount points, labels, model names, and file paths are never corrupted when split across pipe chunks; a final unterminated scanner record is parsed instead of dropped.
- Cleanup, duplicate-trash, and mount/unmount actions re-validate identity (device/inode and real path) at execute time, refuse symlinks and mounted filesystems, and report partial data instead of looking complete.
- Output caps are counted in bytes, and truncated or partial results are disclosed in the interface and exports.
- Existing settings and user data are preserved.

## Assets

- `DiskForge-1.0.3-linux-x86_64.AppImage`
- `DiskForge-1.0.3-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS`
