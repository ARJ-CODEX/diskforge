// DiskForge scanner by A.R.J.
// Modes (JSON lines on stdout; progress lines first, one result line last):
//   analyze <root> <maxFiles>
//   dupes   <root> <minSize> <maxFiles>
//   sizes   <path>...            -> one {"path","bytes","files"} line per path
// Symlinks are never followed. Unreadable entries are counted, never fatal.
use std::collections::{HashMap, HashSet};
use std::os::unix::fs::MetadataExt;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn category(name: &str) -> &'static str {
    let ext = match name.rfind('.') {
        Some(i) if i > 0 && i + 1 < name.len() => name[i + 1..].to_ascii_lowercase(),
        _ => return "Other",
    };
    match ext.as_str() {
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "svg" | "bmp" | "tiff" | "heic" | "ico" => "Images",
        "mp4" | "mkv" | "webm" | "mov" | "avi" | "m4v" | "wmv" => "Video",
        "mp3" | "flac" | "ogg" | "wav" | "m4a" | "aac" | "opus" => "Audio",
        "pdf" | "doc" | "docx" | "odt" | "txt" | "md" | "rtf" | "xls" | "xlsx" | "ods"
        | "ppt" | "pptx" | "odp" | "csv" | "epub" => "Documents",
        "zip" | "tar" | "gz" | "bz2" | "xz" | "zst" | "7z" | "rar" | "iso" | "img"
        | "deb" | "rpm" | "appimage" => "Archives",
        "js" | "ts" | "py" | "rs" | "c" | "h" | "cpp" | "hpp" | "java" | "go" | "html"
        | "css" | "json" | "toml" | "yaml" | "yml" | "sh" | "lock" => "Code",
        "db" | "sqlite" | "sqlite3" | "mdb" => "Databases",
        _ => "Other",
    }
}
fn extension(name: &str) -> String {
    match name.rfind('.') {
        Some(i) if i > 0 && i + 1 < name.len() => {
            name[i + 1..].to_ascii_lowercase().chars().take(16).collect()
        }
        _ => "(none)".to_string(),
    }
}

struct FileRec { path: PathBuf, bytes: u64, mtime_ms: i64 }

fn walk(root: &Path, max_files: u64, progress: bool) -> WalkResult {
    let mut r = WalkResult::default();
    let mut seen_inodes: HashSet<(u64, u64)> = HashSet::new();
    let mut stack: Vec<(PathBuf, u32)> = vec![(root.to_path_buf(), 0)];
    let mut entries_seen: u64 = 0;
    while let Some((dir, depth)) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => { r.errors += 1; continue; }
        };
        r.dirs += 1;
        for entry in entries {
            // Dirs/symlinks/hardlinks must not bypass the file cap.
            entries_seen += 1;
            if entries_seen > 1_000_000 { r.truncated = true; stack.clear(); break; }
            let entry = match entry { Ok(e) => e, Err(_) => { r.errors += 1; continue; } };
            let ft = match entry.file_type() { Ok(f) => f, Err(_) => { r.errors += 1; continue; } };
            if ft.is_symlink() { r.symlinks += 1; continue; }
            let p = entry.path();
            if ft.is_dir() && (p == Path::new("/proc") || p == Path::new("/sys")
                || p == Path::new("/dev")) { continue; }
            if ft.is_dir() {
                if depth < 40 { stack.push((p, depth + 1)); }
                else { r.truncated = true; } // deeper files not counted: say so
                continue;
            }
            if !ft.is_file() { continue; }
            let meta = match entry.metadata() { Ok(m) => m, Err(_) => { r.errors += 1; continue; } };
            // A hard link is the same file under another name: counting it
            // again overstates used and duplicate-reclaimable space.
            if meta.nlink() > 1 && !seen_inodes.insert((meta.dev(), meta.ino())) {
                r.hardlinks += 1;
                continue;
            }
            if r.files.len() as u64 >= max_files { r.truncated = true; stack.clear(); break; }
            let mtime_ms = meta.modified().ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64).unwrap_or(0);
            r.total_bytes = r.total_bytes.saturating_add(meta.len());
            r.files.push(FileRec { path: p, bytes: meta.len(), mtime_ms });
            if progress && r.files.len() % 4000 == 0 {
                println!("{{\"type\":\"progress\",\"files\":{},\"bytes\":{}}}",
                    r.files.len(), r.total_bytes);
            }
        }
    }
    r
}
#[derive(Default)]
struct WalkResult {
    files: Vec<FileRec>, total_bytes: u64, dirs: u64, errors: u64,
    symlinks: u64, hardlinks: u64, truncated: bool,
}

fn file_json(f: &FileRec) -> String {
    format!("{{\"path\":\"{}\",\"bytes\":{},\"mtimeMs\":{}}}",
        esc(&f.path.to_string_lossy()), f.bytes, f.mtime_ms)
}

fn analyze(root: &Path, max_files: u64) -> String {
    let r = walk(root, max_files, true);
    let now_ms = SystemTime::now().duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64).unwrap_or(0);
    let mut sorted: Vec<&FileRec> = r.files.iter().collect();
    sorted.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    let largest: Vec<String> = sorted.iter().take(50).map(|f| file_json(f)).collect();
    let old: Vec<String> = sorted.iter()
        .filter(|f| f.bytes >= 10 * 1024 * 1024 && now_ms - f.mtime_ms > 90 * 24 * 3600 * 1000)
        .take(50).map(|f| file_json(f)).collect();
    let mut cats: HashMap<&str, (u64, u64)> = HashMap::new();
    let mut exts: HashMap<String, (u64, u64)> = HashMap::new();
    let mut dir_sizes: HashMap<PathBuf, u64> = HashMap::new();
    for f in &r.files {
        let name = f.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let c = cats.entry(category(&name)).or_default();
        c.0 += f.bytes; c.1 += 1;
        let mut ext = extension(&name);
        if !exts.contains_key(&ext) && exts.len() >= 5000 { ext = "(other)".to_string(); }
        let x = exts.entry(ext).or_default();
        x.0 += f.bytes; x.1 += 1;
        let mut anc = f.path.parent().map(|p| p.to_path_buf());
        while let Some(a) = anc {
            if a == root { break; }
            *dir_sizes.entry(a.clone()).or_default() += f.bytes;
            anc = a.parent().map(|p| p.to_path_buf());
            if let Some(ref a2) = anc { if !a2.starts_with(root) && *a2 != root { break; } }
        }
    }
    let mut cat_rows: Vec<(&str, u64, u64)> = cats.into_iter().map(|(k, v)| (k, v.0, v.1)).collect();
    cat_rows.sort_by(|a, b| b.1.cmp(&a.1));
    let mut ext_rows: Vec<(String, u64, u64)> = exts.into_iter().map(|(k, v)| (k, v.0, v.1)).collect();
    ext_rows.sort_by(|a, b| b.1.cmp(&a.1));
    let mut folders: Vec<(PathBuf, u64)> = dir_sizes.into_iter().collect();
    folders.sort_by(|a, b| b.1.cmp(&a.1));
    let folder_json = |p: &Path, b: u64| format!(
        "{{\"path\":\"{}\",\"label\":\"{}\",\"bytes\":{}}}",
        esc(&p.to_string_lossy()),
        esc(&p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()), b);
    let largest_folders: Vec<String> = folders.iter().take(40)
        .map(|(p, b)| folder_json(p, *b)).collect();
    let top_level: Vec<String> = folders.iter()
        .filter(|(p, _)| p.parent() == Some(root))
        .map(|(p, b)| folder_json(p, *b)).collect();
    format!(
        "{{\"type\":\"result\",\"root\":\"{}\",\"totalBytes\":{},\"fileCount\":{},\"dirCount\":{},\
         \"errors\":{},\"symlinks\":{},\"hardlinks\":{},\"truncated\":{},\"largestFiles\":[{}],\"oldLargeFiles\":[{}],\
         \"largestFolders\":[{}],\"topLevel\":[{}],\"byCategory\":[{}],\"byExtension\":[{}],\
         \"engine\":\"Rust scanner\"}}",
        esc(&root.to_string_lossy()), r.total_bytes, r.files.len(), r.dirs,
        r.errors, r.symlinks, r.hardlinks, r.truncated,
        largest.join(","), old.join(","), largest_folders.join(","), top_level.join(","),
        cat_rows.iter().map(|(k, b, f)| format!(
            "{{\"label\":\"{}\",\"bytes\":{},\"files\":{}}}", k, b, f)).collect::<Vec<_>>().join(","),
        ext_rows.iter().take(20).map(|(k, b, f)| format!(
            "{{\"label\":\"{}\",\"bytes\":{},\"files\":{}}}", esc(k), b, f)).collect::<Vec<_>>().join(","),
    )
}

// SHA-256 (FIPS 180-4), implemented directly; verified by unit tests below.
struct Sha256 { h: [u32; 8], buf: [u8; 64], buf_len: usize, total: u64 }
const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
impl Sha256 {
    fn new() -> Self {
        Sha256 { h: [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                     0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19],
                 buf: [0; 64], buf_len: 0, total: 0 }
    }
    fn block(&mut self, b: &[u8]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([b[i * 4], b[i * 4 + 1], b[i * 4 + 2], b[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let (mut a, mut b2, mut c, mut d, mut e, mut f, mut g, mut h) =
            (self.h[0], self.h[1], self.h[2], self.h[3], self.h[4], self.h[5], self.h[6], self.h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = h.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b2) ^ (a & c) ^ (b2 & c);
            let t2 = s0.wrapping_add(maj);
            h = g; g = f; f = e; e = d.wrapping_add(t1);
            d = c; c = b2; b2 = a; a = t1.wrapping_add(t2);
        }
        self.h[0] = self.h[0].wrapping_add(a); self.h[1] = self.h[1].wrapping_add(b2);
        self.h[2] = self.h[2].wrapping_add(c); self.h[3] = self.h[3].wrapping_add(d);
        self.h[4] = self.h[4].wrapping_add(e); self.h[5] = self.h[5].wrapping_add(f);
        self.h[6] = self.h[6].wrapping_add(g); self.h[7] = self.h[7].wrapping_add(h);
    }
    fn update(&mut self, mut data: &[u8]) {
        self.total = self.total.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 { let b = self.buf; self.block(&b); self.buf_len = 0; }
        }
        while data.len() >= 64 { self.block(&data[..64]); data = &data[64..]; }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }
    fn finish(mut self) -> String {
        let bit_len = self.total.wrapping_mul(8);
        self.update(&[0x80]);
        while self.buf_len != 56 { self.update(&[0]); }
        // Append length without counting it in total: feed bytes manually.
        let len_bytes = bit_len.to_be_bytes();
        self.buf[56..64].copy_from_slice(&len_bytes);
        let b = self.buf;
        self.block(&b);
        self.h.iter().map(|v| format!("{:08x}", v)).collect()
    }
}
fn hash_file(p: &Path, expected_size: u64) -> Option<String> {
    // Refuse symlinks and pin identity/size/mtime across the hash, like the
    // Node engine: a swapped same-size file must not group under old data.
    let before = fs::symlink_metadata(p).ok()?;
    if before.file_type().is_symlink() || !before.is_file()
        || before.len() != expected_size { return None; }
    let mut file = fs::File::open(p).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut read_total: u64 = 0;
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => { read_total += n as u64; hasher.update(&buf[..n]); }
            Err(_) => return None,
        }
    }
    // A file that changed size since the walk must not be grouped under
    // its old size with a hash of new content.
    if read_total != expected_size { return None; }
    let after = fs::symlink_metadata(p).ok()?;
    if after.dev() != before.dev() || after.ino() != before.ino()
        || after.len() != before.len()
        || after.modified().ok() != before.modified().ok() { return None; }
    Some(hasher.finish())
}

fn dupes(root: &Path, min_size: u64, max_files: u64) -> String {
    let r = walk(root, max_files, true);
    let mut by_size: HashMap<u64, Vec<PathBuf>> = HashMap::new();
    let mut scanned: u64 = 0;
    for f in &r.files {
        if f.bytes < min_size { continue; }
        scanned += 1;
        by_size.entry(f.bytes).or_default().push(f.path.clone());
    }
    let mut candidates: Vec<(u64, PathBuf)> = Vec::new();
    for (size, paths) in by_size.iter() {
        if paths.len() > 1 { for p in paths { candidates.push((*size, p.clone())); } }
    }
    candidates.sort();
    let max_hash_bytes: u64 = 4 * 1024 * 1024 * 1024;
    let mut groups: HashMap<(u64, String), Vec<String>> = HashMap::new();
    let mut hashed: u64 = 0;
    let mut hashed_bytes: u64 = 0;
    let mut errors = r.errors;
    let mut truncated = r.truncated;
    for (i, (size, p)) in candidates.iter().enumerate() {
        if hashed_bytes + size > max_hash_bytes { truncated = true; continue; }
        match hash_file(p, *size) {
            Some(hash) => {
                hashed += 1;
                hashed_bytes += size;
                groups.entry((*size, hash)).or_default()
                    .push(p.to_string_lossy().into_owned());
            }
            None => errors += 1,
        }
        if i % 25 == 0 {
            println!("{{\"type\":\"progress\",\"phase\":\"hash\",\"files\":{},\"total\":{},\"bytes\":{}}}",
                i, candidates.len(), hashed_bytes);
        }
    }
    let mut rows: Vec<(u64, String, Vec<String>)> = groups.into_iter()
        .filter(|(_, paths)| paths.len() > 1)
        .map(|((size, hash), mut paths)| { paths.sort(); paths.dedup(); (size, hash, paths) })
        .filter(|(_, _, paths)| paths.len() > 1)
        .collect();
    rows.sort_by(|a, b| (b.0 * (b.2.len() as u64 - 1)).cmp(&(a.0 * (a.2.len() as u64 - 1))));
    let reclaimable: u64 = rows.iter().map(|(s, _, p)| s * (p.len() as u64 - 1)).sum();
    let total_groups = rows.len();
    let group_json: Vec<String> = rows.iter().take(200).map(|(size, hash, paths)| format!(
        "{{\"size\":{},\"hash\":\"{}\",\"count\":{},\"reclaimable\":{},\"pathsTruncated\":{},\"paths\":[{}]}}",
        size, hash, paths.len(), size * (paths.len() as u64 - 1), paths.len() > 100,
        paths.iter().take(100).map(|p| format!("\"{}\"", esc(p))).collect::<Vec<_>>().join(",")
    )).collect();
    format!(
        "{{\"type\":\"result\",\"root\":\"{}\",\"minSize\":{},\"scanned\":{},\"candidates\":{},\
         \"hashed\":{},\"hashedBytes\":{},\"errors\":{},\"truncated\":{},\"reclaimable\":{},\"totalGroups\":{},\"groupsTruncated\":{},\
         \"groups\":[{}],\"engine\":\"Rust scanner\"}}",
        esc(&root.to_string_lossy()), min_size, scanned, candidates.len(), hashed,
        hashed_bytes, errors, truncated, reclaimable, total_groups,
        total_groups > 200, group_json.join(","))
}

fn sizes(paths: &[String]) {
    for p in paths {
        let path = Path::new(p);
        // Never follow a symlinked root (see Node dirSize).
        let (bytes, files, errors) = if path.is_symlink() {
            (0, 0, 1)
        } else if path.is_file() {
            match fs::metadata(path) {
                Ok(m) => (m.len(), 1, 0),
                Err(_) => (0, 0, 1),
            }
        } else {
            let r = walk(path, 500_000, false);
            (r.total_bytes, r.files.len() as u64,
             r.errors + if r.truncated { 1 } else { 0 })
        };
        println!("{{\"path\":\"{}\",\"bytes\":{},\"files\":{},\"errors\":{}}}",
            esc(p), bytes, files, errors);
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        eprintln!("usage: diskforge-scan analyze|dupes|sizes ...");
        return ExitCode::from(2);
    }
    match args[1].as_str() {
        "analyze" => {
            let max: u64 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(300_000).min(300_000);
            println!("{}", analyze(Path::new(&args[2]), max));
            ExitCode::SUCCESS
        }
        "dupes" => {
            let min: u64 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(1024);
            let max: u64 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(200_000).min(200_000);
            println!("{}", dupes(Path::new(&args[2]), min, max));
            ExitCode::SUCCESS
        }
        "sizes" => { sizes(&args[2..]); ExitCode::SUCCESS }
        _ => ExitCode::from(2),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sha(data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(data);
        h.finish()
    }
    #[test]
    fn sha256_vectors() {
        assert_eq!(sha(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(sha(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        // 1,000,000 x 'a' (FIPS example), fed in odd chunks.
        let mut h = Sha256::new();
        let chunk = [b'a'; 997];
        let mut left = 1_000_000usize;
        while left > 0 {
            let n = left.min(chunk.len());
            h.update(&chunk[..n]);
            left -= n;
        }
        assert_eq!(h.finish(),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
    }
    #[test]
    fn escapes_json() {
        assert_eq!(esc("a\"b\\c"), "a\\\"b\\\\c");
    }
    #[test]
    fn analyzes_and_finds_dupes() {
        let dir = std::env::temp_dir().join(format!("df-scan-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("a.bin"), vec![7u8; 5000]).unwrap();
        fs::write(dir.join("sub/b.bin"), vec![7u8; 5000]).unwrap();
        fs::write(dir.join("c.txt"), b"hello").unwrap();
        let out = analyze(&dir, 1000);
        assert!(out.contains("\"totalBytes\":10005"), "{}", out);
        assert!(out.contains("\"fileCount\":3"), "{}", out);
        let d = dupes(&dir, 1024, 1000);
        assert!(d.contains("\"reclaimable\":5000"), "{}", d);
        assert!(d.contains("\"count\":2"), "{}", d);
        let _ = fs::remove_dir_all(&dir);
    }
}
