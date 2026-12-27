# DiskForge User Guide

Version 1.0.5. Download: https://github.com/ARJ-CODEX/diskforge/releases

Owner: A.R.J  
Official GitHub: https://github.com/ARJ-CODEX

DiskForge is a native Ubuntu/Linux desktop application for storage analysis,
duplicate finding, safe cleanup, and drive health. It works fully offline and
sends no data anywhere.

## Install

Download the AppImage or .deb from the release assets and verify `SHA256SUMS`
before running or installing. Builds are unsigned; no trusted Linux signing
identity is claimed. The AppImage may need the executable permission set
(`chmod +x DiskForge-*.AppImage`) before first launch.

## Overview

Root and home filesystem usage, filesystem count, disk and partition count,
and trash size. Viewing changes nothing. Use the buttons to jump to the space
analyzer or cleanup, or open your home folder.

## Filesystems

Every real mounted filesystem with device, type, total, used, free, use
percentage, and inode usage. Temporary kernel filesystems (tmpfs, proc, sysfs
and similar) and snap loop mounts are omitted. Inode usage matters
independently of bytes: a filesystem with no free inodes cannot create new
files even when space remains. If a filesystem does not report inodes,
DiskForge says so instead of estimating.

## Devices and health

Block devices and partitions with model, size, rotational or solid-state
indication, transport, filesystem, label, and mount point.

SMART health is shown only when the `smartctl` tool is installed and returns
data for a drive (health result, temperature, power-on hours, reallocated and
pending sectors, or NVMe life used and spare). If the tool is missing or
returns nothing — reading SMART usually needs administrator rights, and
DiskForge does not elevate silently — the view states that plainly. No health
values are ever estimated.

Removable media can be mounted or unmounted with a confirmation when the
`udisksctl` tool is available. Only removable or user-mounted media are
eligible; system disks, the root filesystem, `/home`, and boot partitions are
never touched. Unmounting asks you to close open files first.

## Space analyzer

Choose Home, Downloads, Documents, or any folder. The scan reports total size,
file and folder counts, a treemap of top-level folders, largest folders,
largest files, large files untouched for over 90 days (over 10 MB), and a
file-type breakdown with top extensions.

Safety and honesty rules:

- Symbolic links are never followed, so link loops cannot trap the scan.
- Unreadable items are skipped, counted, and reported.
- Scans are bounded (file cap and folder-depth cap) and cancellable; a truncated scan says so.
- Hard links are the same file under another name and are counted once.
- The analyzer is read-only. Use Reveal to open an item in your file manager.

A bundled Rust scanner performs the walk; a Node implementation with identical
results is the automatic fallback.

## Duplicate finder

Choose a folder and a minimum file size. Files of equal size are hashed with
SHA-256; only files with identical size and hash are grouped, so same-size
files with different content are never reported as duplicates. Each group
shows the hash, copy count, and reclaimable space if one copy is kept.

Nothing is ever deleted automatically. For each copy you may Reveal it, or
move that one specific file to the trash after confirming the exact path. It
can be restored from the trash until the trash is emptied. Only files from the
latest duplicate scan can be moved this way, and the file's size and hash
are re-verified (with another identical copy still present) before it moves. Scans are bounded and
cancellable, and unreadable files are counted.

## Cleanup and trash

Cleanup is preview-first (dry run): application cache, thumbnail cache, and
trash items are listed with exact paths and sizes before anything can be
removed.

- Only allowlisted paths inside `~/.cache` and the trash folders
  (`~/.local/share/Trash/files` and `.../info`) can be removed. Documents,
  home itself, the cache root, and everything outside the allowlist are
  blocked in the main process.
- Symbolic links are refused at removal time.
- Selecting items creates a plan that expires after five minutes; the
  confirmation dialog lists the exact items and total size. Cancelling —
  at selection or at confirmation — removes nothing.
- "Empty trash…" runs the same preview, exact-item confirmation, and expiring
  plan over the trash items (in batches when there are very many; repeat
  until empty). Emptying is permanent. Very large categories list the
  largest items first; clean some and refresh to see more.

## Benchmark

Runs a sequential write and read-back test on a temporary file in your home
folder (128 MB by default), then deletes it — including when cancelled. A
free-space check runs first. Read speed includes the operating system page
cache, so both numbers are indicative rather than laboratory measurements.
Results vary with other system load.

## Safety model

- No shell commands are accepted from the interface; external tools
  (`df`, `lsblk`, `smartctl`, `udisksctl`) are spawned with argument arrays
  only, and every argument is validated.
- The renderer is sandboxed with context isolation and no Node integration.
  Content Security Policy blocks all network connections (`connect-src 'none'`).
- Destructive actions need an explicit confirmation showing the exact items.
- Background scans are single-flight and cancellable; child processes are
  terminated when the app closes, leaving no orphaned workers.

## Support and Pro

DiskForge is free to use. A paid Pro path is prepared in the architecture —
feature entitlements and license-key activation — but no Pro checkout or
license activation is active in this release. The free version is complete
for storage analysis, duplicate finding, safe cleanup, and benchmarking.
You can support A.R.J voluntarily through the coffee icon in the app, which
opens the official donate page: https://arj-donate.pages.dev. No feature is
locked behind a donation.

## Contributor credit

A verified bug reporter may opt in to be credited by chosen display name and
GitHub profile as a development contributor. A.R.J remains the owner. See
[CONTRIBUTING.md](CONTRIBUTING.md) and [CONTRIBUTORS.md](CONTRIBUTORS.md).

## Troubleshooting

- **SMART shows no data** — install the smartmontools package, or accept that
  reading SMART needs administrator rights. DiskForge reports the absence
  honestly rather than guessing.
- **No Mount buttons** — the `udisksctl` tool (udisks2 package) is not
  installed, or no removable media is present.
- **Scan totals look low** — check the reported unreadable-item count and
  whether the file cap was reached; both are stated under the summary.
- **A cleanup plan expired** — plans last five minutes by design; scan again
  and re-select.
- **AppImage does not start** — set the executable permission and verify the
  checksum against `SHA256SUMS`.

## License

Proprietary A.R.J License. See [LICENSE](LICENSE).

## Closing the app and unsaved changes

Closing the DiskForge window always asks Stay or Exit first, so the app never closes by accident from its main screen. The question is stronger when there are unsaved changes or work is running, and choosing Stay leaves everything untouched. Moving between views is immediate; jobs keep running across views. If a disk job is running, exiting cancels it and waits for cleanup (including removing any benchmark temp file) before closing. After you confirm Exit, DiskForge stops its own helper processes and waits for cleanup, so no zombie or orphaned processes are left behind. Your saved data and settings are preserved.
