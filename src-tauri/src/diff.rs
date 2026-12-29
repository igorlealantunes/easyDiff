//! File list and file contents for a (base tree, target tree) pair.

use crate::git::Git;
use anyhow::{Result, bail};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::process::Stdio;

/// Contents larger than this are not sent to the frontend.
pub const MAX_CONTENT_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FileStatus {
    Added,
    Deleted,
    Modified,
    Renamed,
    Copied,
    Typechange,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FileEntry {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
    /// Full object ids of the two sides (all zeros when a side doesn't exist).
    /// The frontend caches contents by these, so a refresh after editing one
    /// file reloads only that file.
    pub old_oid: String,
    pub new_oid: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiffSummary {
    pub base_tree: String,
    pub target_tree: String,
    pub base_label: String,
    pub target_label: String,
    pub files: Vec<FileEntry>,
    pub total_additions: u32,
    pub total_deletions: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FileContents {
    /// None when the file doesn't exist on that side (added / deleted).
    pub old: Option<String>,
    pub new: Option<String>,
    /// Set when contents were skipped: "binary" or "too_large".
    pub skipped: Option<String>,
}

/// Parse `--numstat -z` records from a NUL-split slice iterator into
/// `path -> (additions, deletions, is_binary)`.
/// Renames appear as `add\tdel\t\0old\0new\0`.
fn parse_numstat_iter<'a>(parts: &mut impl Iterator<Item = &'a [u8]>) -> HashMap<String, (u32, u32, bool)> {
    let mut out = HashMap::new();
    while let Some(rec) = parts.next() {
        if rec.is_empty() {
            continue;
        }
        let rec = String::from_utf8_lossy(rec);
        let mut cols = rec.splitn(3, '\t');
        let (Some(a), Some(d), Some(path)) = (cols.next(), cols.next(), cols.next()) else {
            continue;
        };
        let path = if path.is_empty() {
            // Rename: the next two NUL-separated fields are old and new paths.
            let _old = parts.next();
            match parts.next() {
                Some(new) => String::from_utf8_lossy(new).into_owned(),
                None => continue,
            }
        } else {
            path.to_string()
        };
        let binary = a == "-" || d == "-";
        out.insert(
            path,
            (a.parse().unwrap_or(0), d.parse().unwrap_or(0), binary),
        );
    }
    out
}

/// Parse combined `--raw --numstat -z -M` output in a single pass.
fn parse_raw_and_numstat(raw: &[u8]) -> Vec<FileEntry> {
    let mut parts = raw.split(|b| *b == 0).peekable();
    let mut statuses: Vec<(FileStatus, String, Option<String>, String, String)> = Vec::new();
    while let Some(&rec) = parts.peek() {
        if rec.is_empty() {
            parts.next();
            continue;
        }
        if !rec.starts_with(b":") {
            break;
        }
        let header = parts.next().unwrap();
        let header_str = String::from_utf8_lossy(header);
        // Header format: ":mode1 mode2 oid1 oid2 STATUS"
        let mut fields = header_str.split(' ');
        let (old_oid, new_oid) = (
            fields.nth(2).unwrap_or_default().to_string(),
            fields.next().unwrap_or_default().to_string(),
        );
        let code = header_str.rsplit(' ').next().unwrap_or("M");
        let kind = code.chars().next().unwrap_or('M');
        match kind {
            'R' | 'C' => {
                let (Some(old), Some(new)) = (parts.next(), parts.next()) else {
                    break;
                };
                let status = if kind == 'R' { FileStatus::Renamed } else { FileStatus::Copied };
                statuses.push((
                    status,
                    String::from_utf8_lossy(new).into_owned(),
                    Some(String::from_utf8_lossy(old).into_owned()),
                    old_oid,
                    new_oid,
                ));
            }
            _ => {
                let Some(path) = parts.next() else {
                    break;
                };
                let status = match kind {
                    'A' => FileStatus::Added,
                    'D' => FileStatus::Deleted,
                    'T' => FileStatus::Typechange,
                    _ => FileStatus::Modified,
                };
                statuses.push((status, String::from_utf8_lossy(path).into_owned(), None, old_oid, new_oid));
            }
        }
    }
    let numstat = parse_numstat_iter(&mut parts);
    let mut files: Vec<FileEntry> = statuses
        .into_iter()
        .map(|(status, path, old_path, old_oid, new_oid)| {
            let (additions, deletions, is_binary) =
                numstat.get(&path).copied().unwrap_or((0, 0, false));
            FileEntry { path, old_path, status, additions, deletions, is_binary, old_oid, new_oid }
        })
        .collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// List the changed files between two trees, sorted by path.
pub fn list_files(git: &Git, base: &str, target: &str) -> Result<Vec<FileEntry>> {
    Ok(parse_raw_and_numstat(&git.diff_raw_and_numstat(base, target)?))
}

pub fn summary(
    git: &Git,
    base: &str,
    target: &str,
    base_label: String,
    target_label: String,
) -> Result<DiffSummary> {
    let files = list_files(git, base, target)?;
    let total_additions = files.iter().fold(0u32, |acc, f| acc.saturating_add(f.additions));
    let total_deletions = files.iter().fold(0u32, |acc, f| acc.saturating_add(f.deletions));
    Ok(DiffSummary {
        base_tree: base.to_string(),
        target_tree: target.to_string(),
        base_label,
        target_label,
        files,
        total_additions,
        total_deletions,
    })
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct RangeStat {
    pub files: u32,
    pub additions: u32,
    pub deletions: u32,
}

/// (files changed, additions, deletions) between two trees without allocating path strings.
pub fn stat(git: &Git, base: &str, target: &str) -> Result<(u32, u32, u32)> {
    let raw = git.diff_numstat(base, target)?;
    let mut parts = raw.split(|b| *b == 0);
    let mut files = 0u32;
    let mut adds = 0u32;
    let mut dels = 0u32;
    while let Some(rec) = parts.next() {
        if rec.is_empty() {
            continue;
        }
        let rec = String::from_utf8_lossy(rec);
        let mut cols = rec.splitn(3, '\t');
        let (Some(a), Some(d), Some(path)) = (cols.next(), cols.next(), cols.next()) else {
            continue;
        };
        if path.is_empty() {
            // Rename/copy: skip the two following NUL-separated paths (old, new).
            let _ = parts.next();
            if parts.next().is_none() {
                continue;
            }
        }
        files = files.saturating_add(1);
        adds = adds.saturating_add(a.parse().unwrap_or(0));
        dels = dels.saturating_add(d.parse().unwrap_or(0));
    }
    Ok((files, adds, dels))
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|b| *b == 0)
}

/// Full old and new contents of one file, loaded lazily per file.
pub fn file_contents(
    git: &Git,
    base: &str,
    target: &str,
    path: &str,
    old_path: Option<&str>,
) -> Result<FileContents> {
    let old_name = old_path.unwrap_or(path);
    let (old, new) = match git.read_blob_pair(base, old_name, target, path, MAX_CONTENT_BYTES)? {
        crate::git::BlobPair::TooLarge => {
            return Ok(FileContents { old: None, new: None, skipped: Some("too_large".into()) });
        }
        crate::git::BlobPair::Loaded { old, new } => (old, new),
    };
    if old.is_none() && new.is_none() {
        // Neither side is a blob: a submodule (gitlink) pointer change.
        return Ok(FileContents { old: None, new: None, skipped: Some("submodule".into()) });
    }
    if old.as_deref().is_some_and(looks_binary) || new.as_deref().is_some_and(looks_binary) {
        return Ok(FileContents { old: None, new: None, skipped: Some("binary".into()) });
    }
    Ok(FileContents {
        old: old.map(crate::git::bytes_to_string),
        new: new.map(crate::git::bytes_to_string),
        skipped: None,
    })
}

fn contains_ignore_ascii_case(hay: &[u8], needle_lower: &[u8]) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if hay.len() < needle_lower.len() {
        return false;
    }
    hay.windows(needle_lower.len())
        .any(|w| w.iter().zip(needle_lower).all(|(a, b)| a.to_ascii_lowercase() == *b))
}

fn line_matches(line: &str, needle: &str, needle_lower: &str, case_sensitive: bool, ascii_needle: bool) -> bool {
    if case_sensitive {
        line.contains(needle)
    } else if ascii_needle {
        contains_ignore_ascii_case(line.as_bytes(), needle_lower.as_bytes())
    } else {
        line.to_lowercase().contains(needle_lower)
    }
}

struct ChildGuard(std::process::Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Bytes of one diff line that search looks at. A minified bundle can be a
/// single 100 MB line; beyond this the rest of the line is skipped, not buffered.
const MAX_SEARCH_LINE: usize = 1024 * 1024;

/// Read one line into `buf` (without the newline), keeping at most `max`
/// bytes and discarding the rest. Returns false at EOF.
fn read_capped_line(reader: &mut impl BufRead, buf: &mut Vec<u8>, max: usize) -> std::io::Result<bool> {
    let mut any = false;
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(any);
        }
        any = true;
        let (line_part, done) = match chunk.iter().position(|b| *b == b'\n') {
            Some(i) => (&chunk[..i], Some(i + 1)),
            None => (chunk, None),
        };
        let room = max.saturating_sub(buf.len());
        buf.extend_from_slice(&line_part[..line_part.len().min(room)]);
        let used = done.unwrap_or(chunk.len());
        reader.consume(used);
        if done.is_some() {
            return Ok(true);
        }
    }
}

/// Stream `git diff -U0` and return paths whose added or deleted lines
/// contain `query`. Returns early (empty) once `cancelled()` says a newer
/// search replaced this one; dropping the guard kills git.
pub fn search_changed_lines(
    git: &Git,
    base: &str,
    target: &str,
    query: &str,
    case_sensitive: bool,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<String>> {
    if !crate::git::is_valid_oid(base) || !crate::git::is_valid_oid(target) {
        bail!("invalid tree object id");
    }
    let needle = query.trim();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let needle_lower = if case_sensitive { String::new() } else { needle.to_lowercase() };
    let ascii_needle = needle.is_ascii();

    let mut child = ChildGuard(
        git.command(
            [
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                // `color.diff=always` in repo config beats `color.ui=false`.
                "--no-color",
                "--src-prefix=a/",
                "--dst-prefix=b/",
                "-U0",
                "-M",
                base,
                target,
            ],
            &[],
        )
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?,
    );

    let stdout = child.0.stdout.take().expect("piped stdout");
    let mut reader = BufReader::new(stdout);
    let mut buf = Vec::with_capacity(1024);
    let mut hits = Vec::new();
    let mut old_path: Option<String> = None;
    let mut new_path: Option<String> = None;
    let mut in_hunk = false;
    let mut matched = false;

    loop {
        if buf.capacity() > 64 * 1024 {
            buf = Vec::with_capacity(1024);
        } else {
            buf.clear();
        }
        if !read_capped_line(&mut reader, &mut buf, MAX_SEARCH_LINE)? {
            break;
        }
        if cancelled() {
            return Ok(Vec::new());
        }
        while matches!(buf.last(), Some(b'\n' | b'\r')) {
            buf.pop();
        }
        if buf.starts_with(b"diff --git ") {
            old_path = None;
            new_path = None;
            in_hunk = false;
            matched = false;
            continue;
        }
        if matched {
            continue;
        }
        if !in_hunk {
            if let Some(rest) = buf.strip_prefix(b"--- ") {
                old_path = header_path(rest, b"a/");
            } else if let Some(rest) = buf.strip_prefix(b"+++ ") {
                new_path = header_path(rest, b"b/");
            } else if buf.starts_with(b"@@ ") {
                in_hunk = true;
            }
            continue;
        }
        if buf.starts_with(b"@@ ") {
            continue;
        }
        if matches!(buf.first(), Some(b'+' | b'-')) {
            let text = String::from_utf8_lossy(&buf[1..]);
            if line_matches(&text, needle, &needle_lower, case_sensitive, ascii_needle) {
                if let Some(path) = new_path.clone().or_else(|| old_path.clone()) {
                    hits.push(path);
                }
                matched = true;
            }
        }
    }
    let status = child.0.wait()?;
    if !status.success() {
        bail!("git diff failed while searching ({status})");
    }
    Ok(hits)
}

/// Path from a `--- a/x` / `+++ b/x` header: strips the prefix, the trailing
/// tab git adds to paths with spaces, and C-style quoting (paths with tabs,
/// newlines, quotes or backslashes). None for `/dev/null`.
fn header_path(rest: &[u8], prefix: &[u8]) -> Option<String> {
    let rest = rest.strip_suffix(b"\t").unwrap_or(rest);
    let unquoted;
    let rest = if rest.len() >= 2 && rest[0] == b'"' && rest[rest.len() - 1] == b'"' {
        unquoted = c_unquote(&rest[1..rest.len() - 1]);
        &unquoted[..]
    } else {
        rest
    };
    rest.strip_prefix(prefix).map(|p| String::from_utf8_lossy(p).into_owned())
}

/// Undo git's C-style path quoting (`\t`, `\n`, `\"`, `\\`, octal bytes).
fn c_unquote(s: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if s[i] != b'\\' || i + 1 >= s.len() {
            out.push(s[i]);
            i += 1;
            continue;
        }
        let c = s[i + 1];
        i += 2;
        match c {
            b'a' => out.push(7),
            b'b' => out.push(8),
            b'f' => out.push(12),
            b'n' => out.push(b'\n'),
            b'r' => out.push(b'\r'),
            b't' => out.push(b'\t'),
            b'v' => out.push(11),
            b'0'..=b'3' if s.get(i..i + 2).is_some_and(|d| d.iter().all(|d| (b'0'..=b'7').contains(d))) => {
                out.push((c - b'0') * 64 + (s[i] - b'0') * 8 + (s[i + 1] - b'0'));
                i += 2;
            }
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::snapshots::working_tree;
    use std::path::Path;
    use std::process::Command;

    pub fn sh(dir: &Path, args: &[&str]) {
        let st = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(args)
            .status()
            .unwrap();
        assert!(st.success(), "git {args:?} failed");
    }

    pub fn write(dir: &Path, path: &str, body: &str) {
        let p = dir.join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }

    /// A repo with one commit containing a.txt, b.txt and old.txt.
    pub fn fixture() -> (tempfile::TempDir, Git) {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        sh(dir, &["init", "-q", "-b", "main"]);
        write(dir, "a.txt", "one\ntwo\nthree\n");
        write(dir, "b.txt", "delete me\n");
        write(dir, "old.txt", "line 1\nline 2\nline 3\nline 4\nline 5\n");
        write(dir, ".gitignore", "ignored.log\n");
        sh(dir, &["add", "-A"]);
        sh(dir, &["commit", "-q", "-m", "init"]);
        let git = Git::discover(dir).unwrap();
        (tmp, git)
    }

    fn find<'a>(files: &'a [FileEntry], path: &str) -> &'a FileEntry {
        files.iter().find(|f| f.path == path).unwrap_or_else(|| panic!("{path} missing: {files:?}"))
    }

    #[test]
    fn uncommitted_covers_modify_add_delete_untracked_rename() {
        let (tmp, git) = fixture();
        let dir = tmp.path();
        write(dir, "a.txt", "one\nTWO\nthree\nfour\n"); // modify
        std::fs::remove_file(dir.join("b.txt")).unwrap(); // delete
        write(dir, "src/new.rs", "fn main() {}\n"); // untracked
        write(dir, "ignored.log", "noise\n"); // ignored
        std::fs::rename(dir.join("old.txt"), dir.join("moved.txt")).unwrap(); // rename
        write(dir, "staged.txt", "staged\n");
        sh(dir, &["add", "staged.txt"]); // added via index

        let head = git.head_tree().unwrap();
        let work = working_tree(&git).unwrap();
        let files = list_files(&git, &head, &work).unwrap();

        let a = find(&files, "a.txt");
        assert_eq!((a.status, a.additions, a.deletions), (FileStatus::Modified, 2, 1));
        assert_eq!(find(&files, "b.txt").status, FileStatus::Deleted);
        let n = find(&files, "src/new.rs");
        assert_eq!((n.status, n.additions), (FileStatus::Added, 1));
        assert_eq!(find(&files, "staged.txt").status, FileStatus::Added);
        let m = find(&files, "moved.txt");
        assert_eq!(m.status, FileStatus::Renamed);
        assert_eq!(m.old_path.as_deref(), Some("old.txt"));
        assert!(files.iter().all(|f| f.path != "ignored.log"));
        let paths: Vec<_> = files.iter().map(|f| f.path.clone()).collect();
        let mut sorted = paths.clone();
        sorted.sort();
        assert_eq!(paths, sorted);
    }

    #[test]
    fn staged_only_shows_index() {
        let (tmp, git) = fixture();
        let dir = tmp.path();
        write(dir, "a.txt", "staged change\n");
        sh(dir, &["add", "a.txt"]);
        write(dir, "a.txt", "unstaged on top\n");
        write(dir, "untracked.txt", "x\n");
        let files = list_files(&git, &git.head_tree().unwrap(), &git.index_tree().unwrap()).unwrap();
        assert_eq!(files.len(), 1);
        let c = file_contents(&git, &git.head_tree().unwrap(), &git.index_tree().unwrap(), "a.txt", None).unwrap();
        assert_eq!(c.new.as_deref(), Some("staged change\n"));
    }

    #[test]
    fn contents_for_added_deleted_and_binary() {
        let (tmp, git) = fixture();
        let dir = tmp.path();
        std::fs::remove_file(dir.join("b.txt")).unwrap();
        write(dir, "c.txt", "brand new\n");
        std::fs::write(dir.join("img.bin"), [0u8, 1, 2, 3, 0, 9]).unwrap();
        let head = git.head_tree().unwrap();
        let work = working_tree(&git).unwrap();

        let del = file_contents(&git, &head, &work, "b.txt", None).unwrap();
        assert_eq!((del.old.as_deref(), del.new.as_deref()), (Some("delete me\n"), None));
        let add = file_contents(&git, &head, &work, "c.txt", None).unwrap();
        assert_eq!((add.old.as_deref(), add.new.as_deref()), (None, Some("brand new\n")));
        let bin = file_contents(&git, &head, &work, "img.bin", None).unwrap();
        assert_eq!(bin.skipped.as_deref(), Some("binary"));
        let files = list_files(&git, &head, &work).unwrap();
        assert!(find(&files, "img.bin").is_binary);
    }

    #[test]
    fn branch_mode_uses_merge_base() {
        let (tmp, git) = fixture();
        let dir = tmp.path();
        sh(dir, &["checkout", "-q", "-b", "feature"]);
        write(dir, "feature.txt", "f\n");
        sh(dir, &["add", "-A"]);
        sh(dir, &["commit", "-q", "-m", "feature"]);
        // main moves on after the branch point; that must not show up.
        sh(dir, &["checkout", "-q", "main"]);
        write(dir, "main-only.txt", "m\n");
        sh(dir, &["add", "-A"]);
        sh(dir, &["commit", "-q", "-m", "main"]);
        sh(dir, &["checkout", "-q", "feature"]);
        write(dir, "wip.txt", "w\n");

        let base = git.merge_base_tree("main").unwrap();
        let work = working_tree(&git).unwrap();
        let paths: Vec<_> = list_files(&git, &base, &work).unwrap().into_iter().map(|f| f.path).collect();
        assert_eq!(paths, vec!["feature.txt", "wip.txt"]);
    }

    #[test]
    fn raw_entries_carry_full_oids_and_submodules_are_skipped() {
        let (tmp, git) = fixture();
        let dir = tmp.path();
        write(dir, "a.txt", "changed\n");
        let head = git.head_tree().unwrap();
        let work = working_tree(&git).unwrap();
        let files = list_files(&git, &head, &work).unwrap();
        let a = find(&files, "a.txt");
        assert!(crate::git::is_valid_oid(&a.old_oid) && crate::git::is_valid_oid(&a.new_oid));
        assert_eq!(git.rev_parse(&format!("{work}:a.txt")).unwrap(), a.new_oid);

        // A gitlink (submodule pointer) has no blob on either side.
        let sub = "1111111111111111111111111111111111111111";
        sh(dir, &["update-index", "--add", "--cacheinfo", &format!("160000,{sub},vendor/lib")]);
        let staged = git.index_tree().unwrap();
        let c = file_contents(&git, &head, &staged, "vendor/lib", None).unwrap();
        assert_eq!(c.skipped.as_deref(), Some("submodule"));
    }

    #[test]
    fn capped_line_reader_keeps_a_prefix_and_skips_the_rest() {
        let data = format!("{}\nnext\n", "x".repeat(10_000));
        let mut r = std::io::BufReader::with_capacity(64, data.as_bytes());
        let mut buf = Vec::new();
        assert!(read_capped_line(&mut r, &mut buf, 100).unwrap());
        assert_eq!(buf.len(), 100);
        buf.clear();
        assert!(read_capped_line(&mut r, &mut buf, 100).unwrap());
        assert_eq!(buf, b"next");
        buf.clear();
        assert!(!read_capped_line(&mut r, &mut buf, 100).unwrap());
    }

    #[test]
    fn cancelled_search_stops_early() {
        let (tmp, git) = fixture();
        write(tmp.path(), "a.txt", "needle\n");
        let head = git.head_tree().unwrap();
        let work = working_tree(&git).unwrap();
        assert!(search_changed_lines(&git, &head, &work, "needle", false, &|| true).unwrap().is_empty());
        assert_eq!(search_changed_lines(&git, &head, &work, "needle", false, &|| false).unwrap(), vec!["a.txt"]);
    }

    #[test]
    fn empty_repo_uses_empty_tree() {
        let tmp = tempfile::tempdir().unwrap();
        sh(tmp.path(), &["init", "-q"]);
        write(tmp.path(), "first.txt", "hello\n");
        let git = Git::discover(tmp.path()).unwrap();
        assert_eq!(git.head_tree().unwrap(), crate::git::EMPTY_TREE);
        let files = list_files(&git, &git.head_tree().unwrap(), &working_tree(&git).unwrap()).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].status, FileStatus::Added);
    }

    #[test]
    fn search_changed_lines_matches_added_deleted_and_ignores_context() {
        let (tmp, git) = fixture();
        let dir = tmp.path();
        write(dir, "a.txt", "one\nTWO_CHANGED\nthree\n"); // modifies "two" -> "TWO_CHANGED", "one" is unchanged context
        std::fs::remove_file(dir.join("b.txt")).unwrap(); // deletes "delete me"
        write(dir, "new.txt", "brand NewToken here\n");
        std::fs::write(dir.join("img.bin"), [0u8, b'T', b'W', b'O', 0]).unwrap();
        let head = git.head_tree().unwrap();
        let work = working_tree(&git).unwrap();

        // Unchanged context line "one" must not match.
        assert!(search_changed_lines(&git, &head, &work, "one", false, &|| false).unwrap().is_empty());
        // Case-insensitive matches modified line and ignores binary.
        assert_eq!(search_changed_lines(&git, &head, &work, "two_changed", false, &|| false).unwrap(), vec!["a.txt"]);
        // Case-sensitive respects casing.
        assert!(search_changed_lines(&git, &head, &work, "two_changed", true, &|| false).unwrap().is_empty());
        assert_eq!(search_changed_lines(&git, &head, &work, "TWO_CHANGED", true, &|| false).unwrap(), vec!["a.txt"]);
        // Deleted file matches removed text.
        assert_eq!(search_changed_lines(&git, &head, &work, "delete me", false, &|| false).unwrap(), vec!["b.txt"]);
        // Added file matches added text.
        assert_eq!(search_changed_lines(&git, &head, &work, "NewToken", true, &|| false).unwrap(), vec!["new.txt"]);
        // Paths containing spaces must not retain git's trailing tab.
        write(dir, "my folder/my file.txt", "spaced_needle\n");
        let work2 = working_tree(&git).unwrap();
        assert_eq!(
            search_changed_lines(&git, &head, &work2, "spaced_needle", false, &|| false).unwrap(),
            vec!["my folder/my file.txt"]
        );
        // Paths git C-quotes (tab), and repo config forcing colour.
        write(dir, "tab\there.txt", "quoted_needle\n");
        crate::diff::tests::sh(dir, &["config", "color.diff", "always"]);
        let work3 = working_tree(&git).unwrap();
        assert_eq!(search_changed_lines(&git, &head, &work3, "quoted_needle", false, &|| false).unwrap(), vec!["tab\there.txt"]);
    }
}
