# Rust Assessment — DiskForge

Date: 2026-12-16. Owner: A.R.J.

## Candidate

Directory analysis and duplicate detection over a home tree: the workloads
that walk thousands of files and hash candidates, and that decide whether the
Space analyzer and Duplicate finder feel instant or stuck.

## Measurement

Seeded tree (`tools/seed.mjs`, 6,000 generated files plus duplicates, a 64 MB
sparse file, a 12 MB old file, unicode names, and symlink loops):
262,561,737 bytes in 6,011 files. Three runs each (`tools/bench.mjs`),
identical byte/file totals and identical duplicate groups (same SHA-256
hashes and paths) from both implementations:

| Workload | Rust helper (ms) | Node fallback (ms) |
| --- | --- | --- |
| Analyze | 170 / 27 / 161 | 1,738 / 4,505 / 641 |
| Duplicates (size + SHA-256) | 86 / 103 / 83 | 1,374 / 2,899 / 985 |

Rust is roughly 4–25x faster for analysis and 10–28x faster for duplicate
detection here. The walk is syscall- and allocation-bound; the Node version
pays per-entry promise/stat overhead, and its streaming hash pays per-chunk
event overhead. Timings on this shared machine vary between runs, but the
ordering never inverted.

## Decision

Ship the Rust helper (`diskforge-scan`, modes `analyze`, `dupes`, `sizes`) as
a bundled native binary via `extraResources`, with the Node implementation
(`scan.js`) retained as an automatic fallback if the binary is missing or
fails. Both emit the same result shape; the test suite asserts identical
totals, hashes, and reclaimable bytes on a seeded tree.

The helper implements SHA-256 directly (no external crates) and is verified
against the standard test vectors, including the 1,000,000-byte example fed
in odd-sized chunks. It never follows symbolic links, counts unreadable
entries, streams progress lines, and is killed on cancel or app exit, so no
orphaned worker remains.

Everything else (df/lsblk/SMART parsing, treemap layout, cleanup policy, UI)
stays in JavaScript: those paths measure far below frame budget and Rust
would add boundary cost without benefit, consistent with the measure-first
rule.
