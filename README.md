# DiskForge

FORGE brand. Owner and author: A.R.J. Official GitHub: https://github.com/ARJ-CODEX — repository: https://github.com/ARJ-CODEX/diskforge

Ubuntu storage analysis and care by A.R.J. A native Linux desktop application
(AppImage and .deb) with filesystem and inode usage, block devices, SMART
drive health where available, a space analyzer with treemap, a SHA-256
duplicate finder, preview-first safe cleanup, trash management,
removable-media mount and unmount, and a sequential disk benchmark.

Official GitHub: https://github.com/ARJ-CODEX

## Highlights

- **Overview** — root and home usage, filesystem and device counts, trash size.
- **Filesystems** — every real mounted filesystem: type, total, used, free,
  use percentage, and inode usage. Unreported values are stated, not estimated.
- **Devices and health** — disks and partitions with model, size, media type,
  transport, filesystem, label, and mount point. SMART health only when
  `smartctl` is installed and returns data; otherwise an honest explanation.
  Removable media mount/unmount via `udisksctl` with confirmation; system
  disks are never touched.
- **Space analyzer** — treemap of top-level folders, largest folders and
  files, large files untouched for over 90 days, file-type breakdown.
  Symbolic links are never followed; permission errors are counted; scans are
  bounded and cancellable. Powered by a bundled Rust scanner with an identical
  Node fallback.
- **Duplicate finder** — equal-size files hashed with SHA-256; only identical
  hashes group. Nothing is deleted automatically; one specific copy can be
  moved to trash after exact confirmation.
- **Cleanup** — dry-run preview of application cache, thumbnail cache, and
  trash. Allowlisted paths only, symbolic links refused, exact-item
  confirmation, expiring plans.
- **Benchmark** — sequential write/read on a temporary home file, always
  deleted afterwards, with the page-cache caveat stated.

## Safety model

No shell commands are accepted from the interface. The renderer is sandboxed
with context isolation and no Node integration; the Content Security Policy
blocks all network connections. Every action is a named, validated IPC
operation in the main process, and destructive actions need an explicit
confirmation showing the exact items. DiskForge works fully offline.

## Install

Download the AppImage or .deb from the release assets, verify `SHA256SUMS`,
then run the AppImage or install the .deb with your package manager.
Builds are unsigned; no trusted Linux signing identity is claimed.

## Guide

See [GUIDE.md](GUIDE.md). The same guide is available inside the app.

## Pro and sponsor

The free version is complete and no feature is locked. A Pro path is
planned in the architecture, but no Pro checkout or license activation is
active in this release. You can support A.R.J voluntarily through the
coffee icon in the app, which opens the official donate page:
https://arj-donate.pages.dev. No feature is locked behind a donation.

## License

Proprietary A.R.J License. See [LICENSE](LICENSE).

## Contributor credit

A verified bug reporter may opt in to be credited by chosen display name and
GitHub profile as a development contributor. A.R.J remains the owner. See
[CONTRIBUTING.md](CONTRIBUTING.md) and [CONTRIBUTORS.md](CONTRIBUTORS.md).

## Version 1.0.5 — credit-text update

Removed the "By A.R.J" credit text from the interface. The three circular A.R.J link icons (GitHub, A.R.J apps home, and the coffee donate icon) and © A.R.J remain in the menu footer, with no bottom footer bar. Existing settings and user data are preserved. You can support A.R.J voluntarily through the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. No feature is locked behind a donation.

## Version 1.0.4 — A.R.J links update

Three circular A.R.J link icons (GitHub, A.R.J apps home, and the coffee
donate icon) now sit in the menu footer above © A.R.J, with no bottom
footer bar. You can support A.R.J voluntarily through the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. No feature is locked behind a donation.

## Version 1.0.3 — scrollability fix

The navigation drawer now scrolls vertically, so every menu item stays reachable in short windows and at larger font sizes.

## Version 1.0.1 — closing and unsaved changes

Closing the DiskForge window always asks **Stay** or **Exit** first, so the
app never closes by accident from its main screen. The question is
stronger when there are unsaved changes or work is running, and choosing
Stay leaves everything untouched. Internal Back/navigation is immediate
unless unsaved data or a running operation would be lost. If a disk job is running, exiting cancels it and waits for cleanup before closing.
After you confirm Exit, DiskForge stops its own helper processes and waits
for cleanup, so no zombie or orphaned processes are left behind. Saved
data and settings are preserved.

Download DiskForge 1.0.5 (AppImage or .deb, Linux x86_64, unsigned) from
the official releases page:
https://github.com/ARJ-CODEX/diskforge/releases — verify your download
against the published `SHA256SUMS` before installing.
