# DiskForge 1.0.3

Hardening release by A.R.J. Native Linux desktop application: AppImage and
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
