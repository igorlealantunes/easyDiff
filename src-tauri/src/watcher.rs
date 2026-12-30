//! File watcher and change grouping.
//!
//! - Watches the repo root recursively (`notify` via `notify-debouncer-full`,
//!   which batches raw events over ~300 ms). No file-id cache: it walks the
//!   whole tree on start and on every FSEvents rescan (minutes on a monorepo,
//!   holding the lock that delivers events), and we only need paths.
//! - A rescan request (the OS dropped events) counts as "something changed".
//! - Ignores everything under the git dir except `easydiff/checkpoint`
//!   (explicit turn boundary from agent hooks) and `index` / `HEAD` /
//!   `refs/heads` / `packed-refs` (refresh-only, so Staged and branch views,
//!   the current branch and the branch list update live).
//! - Ignores reads (reported on Linux only).
//! - Drops gitignored paths (`git check-ignore`), so build output doesn't
//!   trigger refreshes or snapshots.
//! - Captures: after a short quiet period (1.5 s) take a small snapshot, at
//!   most one every 2 s (more on repos where snapshotting is slow). Captures
//!   aren't shown directly: the frontend groups them into review steps by the
//!   gaps between them, so grouping can change live without re-snapshotting.
//! - Emits `worktree-changed` after each relevant batch and `snapshot-created`
//!   after each new snapshot.

use crate::commands::AppState;
use crate::git::Git;
use crate::snapshots::{self, Snapshot, SnapshotSource};
use anyhow::{Result, bail};
use notify_debouncer_full::notify::{EventKind, RecursiveMode};
use notify_debouncer_full::{Config as DebouncerConfig, DebounceEventResult, NoCache, new_debouncer_opt};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

pub const EVENT_SNAPSHOT_CREATED: &str = "snapshot-created";
pub const EVENT_WORKTREE_CHANGED: &str = "worktree-changed";

/// Batching window for raw file events; also the live-refresh debounce.
const BATCH: Duration = Duration::from_millis(300);

/// Capture timing.
#[derive(Debug, Clone, Copy)]
pub struct CaptureConfig {
    /// Quiet time after the last relevant event before capturing.
    pub quiet: Duration,
    /// Minimum time between two captures. Grows to 4x the last capture's
    /// duration on repos where `git add -A` is slow.
    pub min_interval: Duration,
}

impl Default for CaptureConfig {
    fn default() -> Self {
        Self { quiet: Duration::from_millis(1500), min_interval: Duration::from_secs(2) }
    }
}

/// What the watcher reports; the app turns these into Tauri events.
#[derive(Debug, Clone)]
pub enum WatchEvent {
    SnapshotCreated(Snapshot),
    WorktreeChanged { git_meta: bool },
}

/// Dropping the handle stops the watcher and its thread.
pub struct WatcherHandle {
    _debouncer: Debouncer,
}

type Debouncer = notify_debouncer_full::Debouncer<notify_debouncer_full::notify::RecommendedWatcher, NoCache>;

fn debouncer(tx: mpsc::Sender<DebounceEventResult>) -> notify_debouncer_full::notify::Result<Debouncer> {
    let config = DebouncerConfig::default().with_timeout(BATCH);
    new_debouncer_opt(config, tx, NoCache)
}

#[derive(Debug, Default, PartialEq)]
struct Classified {
    worktree: Vec<PathBuf>,
    checkpoint: bool,
    git_meta: bool,
}

/// Sort event paths into worktree edits, checkpoint touches and git
/// metadata changes; everything else under the git dir is ignored.
/// `common_dir` is where branches and `packed-refs` live (the git dir itself,
/// except in a linked worktree).
fn classify(paths: impl IntoIterator<Item = PathBuf>, git_dir: &Path, common_dir: &Path) -> Classified {
    let checkpoint = git_dir.join("easydiff").join("checkpoint");
    let meta = [git_dir.join("index"), git_dir.join("HEAD"), common_dir.join("packed-refs")];
    let heads = common_dir.join("refs").join("heads");
    let mut out = Classified::default();
    for p in paths {
        if p == checkpoint {
            out.checkpoint = true;
        } else if meta.contains(&p) || (p.starts_with(&heads) && p.extension().is_none_or(|e| e != "lock")) {
            out.git_meta = true;
        } else if !p.starts_with(git_dir) && !p.starts_with(common_dir) && !p.components().any(|c| c.as_os_str() == ".git") {
            out.worktree.push(p);
        }
    }
    out
}

/// Paths that git doesn't ignore (deduplicated).
fn not_ignored(git: &Git, paths: Vec<PathBuf>) -> Vec<PathBuf> {
    if paths.is_empty() {
        return paths;
    }
    let mut seen = HashSet::with_capacity(paths.len());
    let paths: Vec<PathBuf> = paths.into_iter().filter(|p| seen.insert(p.clone())).collect();
    // Index-aware (no `--no-index`): a tracked file that matches an ignore
    // rule still shows up in the diff, so its edits must count.
    let mut cmd = git.command(["check-ignore", "--stdin", "-z"], &[]);
    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let Ok(mut child) = cmd.spawn() else { return paths };
    let mut input = Vec::with_capacity(paths.len() * 48);
    for p in &paths {
        input.extend_from_slice(p.to_string_lossy().as_bytes());
        input.push(0);
    }
    let mut stdin = child.stdin.take().expect("piped stdin");
    // Only spawn a dedicated writer thread when the batch could fill a pipe buffer.
    let writer = if input.len() >= 32_768 {
        Some(std::thread::spawn(move || {
            use std::io::Write;
            let _ = stdin.write_all(&input);
        }))
    } else {
        use std::io::Write;
        let _ = stdin.write_all(&input);
        drop(stdin);
        None
    };
    let out = child.wait_with_output();
    if let Some(w) = writer {
        let _ = w.join();
    }
    let Ok(out) = out else { return paths };
    // Exit code 1 means "nothing ignored"; stdout lists the ignored ones.
    let ignored: HashSet<PathBuf> = out
        .stdout
        .split(|b| *b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| PathBuf::from(String::from_utf8_lossy(s).into_owned()))
        .collect();
    paths.into_iter().filter(|p| !ignored.contains(p)).collect()
}

/// (mtime, size) of the git metadata the UI refreshes on: index, HEAD,
/// packed-refs and every branch ref. FSEvents also reports metadata-only
/// events (attribute/xattr changes, clones of `.git/index` taken for a
/// snapshot), so a "git metadata changed" event is only believed when this
/// actually changed; otherwise each refresh could trigger the next one.
fn meta_signature(git_dir: &Path, common_dir: &Path) -> Vec<(PathBuf, Option<(std::time::SystemTime, u64)>)> {
    let stat = |p: &Path| std::fs::metadata(p).ok().and_then(|m| Some((m.modified().ok()?, m.len())));
    let mut out: Vec<_> = [git_dir.join("index"), git_dir.join("HEAD"), common_dir.join("packed-refs")]
        .into_iter()
        .map(|p| {
            let s = stat(&p);
            (p, s)
        })
        .collect();
    let mut stack = vec![common_dir.join("refs").join("heads")];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let p = e.path();
            match e.file_type() {
                Ok(t) if t.is_dir() => stack.push(p),
                Ok(_) => {
                    let s = stat(&p);
                    out.push((p, s));
                }
                Err(_) => {}
            }
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

const MAX_LABEL_BYTES: u64 = 1024;

fn read_label(path: &Path) -> Option<String> {
    use std::io::Read;
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let file = std::fs::File::open(path).ok()?;
    let mut buf = Vec::with_capacity(meta.len().min(MAX_LABEL_BYTES) as usize);
    file.take(MAX_LABEL_BYTES).read_to_end(&mut buf).ok()?;
    let s = String::from_utf8_lossy(&buf).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s.chars().take(120).collect())
    }
}

pub fn start<F>(emit: F, state: AppState, git: Git, cfg: CaptureConfig) -> Result<WatcherHandle>
where
    F: Fn(WatchEvent) + Send + 'static,
{
    let git_dir = git.git_dir()?;
    let common_dir = git.common_dir().unwrap_or_else(|_| git_dir.clone());
    let easydiff_dir = git.easydiff_dir()?;
    if let Ok(meta) = std::fs::symlink_metadata(&easydiff_dir) {
        if meta.file_type().is_symlink() {
            bail!("refusing to watch symlinked easydiff directory: {}", easydiff_dir.display());
        }
    }
    std::fs::create_dir_all(&easydiff_dir)?;

    let (tx, rx) = mpsc::channel::<DebounceEventResult>();
    let mut debouncer = debouncer(tx)?;
    debouncer.watch(git.root(), RecursiveMode::Recursive)?;
    if !git_dir.starts_with(git.root()) {
        // Linked worktree: its git dir lives elsewhere, watch the parts we need.
        debouncer.watch(&easydiff_dir, RecursiveMode::NonRecursive)?;
        debouncer.watch(&git_dir, RecursiveMode::NonRecursive)?;
    }
    if common_dir != git_dir && !common_dir.starts_with(git.root()) {
        // Branches and packed-refs live in the common dir (refresh-only).
        let _ = debouncer.watch(&common_dir, RecursiveMode::NonRecursive);
        let _ = debouncer.watch(&common_dir.join("refs").join("heads"), RecursiveMode::Recursive);
    }
    // From now on working-tree trees may be reused until the next change.
    git.note_worktree_change();

    let root = git.root().to_path_buf();
    std::thread::Builder::new().name("easydiff-watcher".into()).spawn(move || {
        let debug = std::env::var_os("EASYDIFF_DEBUG").is_some();
        if debug {
            eprintln!("easydiff[watch]: watching {}", root.display());
        }
        let mut deadline: Option<Instant> = None;
        // Wall-clock time of the first relevant event since the last capture.
        let mut first_event_at: Option<u64> = None;
        let mut last_capture: Option<Instant> = None;
        let mut min_interval = cfg.min_interval;
        let mut meta_sig = meta_signature(&git_dir, &common_dir);

        let capture = |source: SnapshotSource, label: Option<String>, first: &mut Option<u64>, min: &mut Duration| {
            let started = Instant::now();
            snapshot(&emit, &state, &root, &git, source, label, first.take());
            let took = started.elapsed();
            *min = cfg.min_interval.max(took * 4);
            if debug {
                eprintln!("easydiff[watch]: {source:?} capture took {took:?}, next min interval {:?}", *min);
            }
            started
        };

        loop {
            let timeout = deadline
                .map(|d| d.saturating_duration_since(Instant::now()))
                .unwrap_or(Duration::from_secs(3600));
            match rx.recv_timeout(timeout) {
                Ok(Ok(events)) => {
                    let rescan = events.iter().any(|e| e.event.need_rescan());
                    // Linux also reports files being opened and closed. Our own diffs read
                    // files, so counting those would make every refresh trigger another.
                    let changes = events.into_iter().filter(|e| !matches!(e.event.kind, EventKind::Access(_)));
                    let mut c = classify(changes.flat_map(|e| e.event.paths), &git_dir, &common_dir);
                    if c.git_meta {
                        let sig = meta_signature(&git_dir, &common_dir);
                        c.git_meta = sig != meta_sig;
                        meta_sig = sig;
                    }
                    let raw = c.worktree.len();
                    let mut worktree = not_ignored(&git, c.worktree);
                    if rescan && worktree.is_empty() {
                        // Events were dropped; we can't tell what changed, so assume the tree did.
                        worktree.push(root.clone());
                    }
                    if !worktree.is_empty() || c.git_meta || c.checkpoint {
                        git.note_worktree_change();
                    }
                    if debug {
                        eprintln!(
                            "easydiff[watch]: {raw} worktree paths ({} not ignored) checkpoint={} meta={} rescan={rescan} e.g. {:?}",
                            worktree.len(), c.checkpoint, c.git_meta, worktree.first()
                        );
                    }
                    if !worktree.is_empty() && first_event_at.is_none() {
                        // Events reach us one batch window after they happened.
                        first_event_at = Some(snapshots::now_ms().saturating_sub(BATCH.as_millis() as u64));
                    }
                    if c.checkpoint {
                        deadline = None;
                        let label = read_label(&easydiff_dir.join("checkpoint"));
                        last_capture = Some(capture(SnapshotSource::Checkpoint, label, &mut first_event_at, &mut min_interval));
                    } else if !worktree.is_empty() {
                        let quiet = Instant::now() + cfg.quiet;
                        let throttle = last_capture.map(|t| t + min_interval).unwrap_or(quiet);
                        deadline = Some(quiet.max(throttle));
                    }
                    if !worktree.is_empty() || c.git_meta || c.checkpoint {
                        emit(WatchEvent::WorktreeChanged { git_meta: c.git_meta });
                    }
                }
                Ok(Err(errors)) => {
                    // We may have missed changes: don't trust the cached tree.
                    git.note_worktree_change();
                    for e in errors {
                        eprintln!("easydiff: watch error: {e}");
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    if deadline.is_some_and(|d| Instant::now() >= d) {
                        deadline = None;
                        last_capture = Some(capture(SnapshotSource::Capture, None, &mut first_event_at, &mut min_interval));
                    }
                }
                // The debouncer was dropped: repo closed or switched.
                Err(RecvTimeoutError::Disconnected) => {
                    if debug {
                        eprintln!("easydiff[watch]: stopped watching {}", root.display());
                    }
                    break;
                }
            }
        }
    })?;

    Ok(WatcherHandle { _debouncer: debouncer })
}

/// Take a snapshot for the repo at `root` if it's still the open one.
fn snapshot(
    emit: &impl Fn(WatchEvent),
    state: &AppState,
    root: &Path,
    git: &Git,
    source: SnapshotSource,
    label: Option<String>,
    changed_at: Option<u64>,
) {
    match state.take_snapshot(git, root, source, label, changed_at) {
        Ok(Some(s)) => emit(WatchEvent::SnapshotCreated(s)),
        Ok(None) => {}
        Err(e) => eprintln!("easydiff: snapshot failed: {e:#}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_ignores_git_dir_except_checkpoint_and_meta() {
        let git_dir = PathBuf::from("/r/.git");
        let c = classify(
            [
                "/r/src/a.rs",
                "/r/.git/objects/ab/cdef",
                "/r/.git/easydiff/index.tmp",
                "/r/.git/easydiff/checkpoint",
                "/r/sub/.git/config",
            ]
            .map(PathBuf::from),
            &git_dir,
            &git_dir,
        );
        assert_eq!(c.worktree, vec![PathBuf::from("/r/src/a.rs")]);
        assert!(c.checkpoint);
        assert!(!c.git_meta);
        for meta in ["/r/.git/index", "/r/.git/HEAD", "/r/.git/packed-refs", "/r/.git/refs/heads/feature/x"] {
            assert!(classify([PathBuf::from(meta)], &git_dir, &git_dir).git_meta, "{meta}");
        }
        assert!(!classify([PathBuf::from("/r/.git/refs/heads/x.lock")], &git_dir, &git_dir).git_meta);
        // Linked worktree: branches live in the common dir.
        let (wt, common) = (PathBuf::from("/r/.git/worktrees/w"), PathBuf::from("/r/.git"));
        assert!(classify([PathBuf::from("/r/.git/refs/heads/feat")], &wt, &common).git_meta);
        assert!(classify([PathBuf::from("/r/.git/packed-refs")], &wt, &common).git_meta);
        assert!(classify([PathBuf::from("/r/.git/worktrees/w/HEAD")], &wt, &common).git_meta);
    }

    #[test]
    fn debouncer_delivers_events_for_a_temp_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let (tx, rx) = mpsc::channel::<DebounceEventResult>();
        let mut d = debouncer(tx).unwrap();
        d.watch(&root, RecursiveMode::Recursive).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        std::fs::write(root.join("x.txt"), "x").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut seen = false;
        while !seen && Instant::now() < deadline {
            if let Ok(Ok(events)) = rx.recv_timeout(Duration::from_millis(500)) {
                seen = events.iter().flat_map(|e| e.event.paths.iter()).any(|p| p.ends_with("x.txt"));
            }
        }
        assert!(seen, "no event for x.txt within 5s");
    }

    /// Next snapshot event within `within`, skipping refresh events.
    fn next_snapshot(rx: &mpsc::Receiver<WatchEvent>, within: Duration) -> Option<Snapshot> {
        let deadline = Instant::now() + within;
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(WatchEvent::SnapshotCreated(s)) => return Some(s),
                Ok(WatchEvent::WorktreeChanged { .. }) => continue,
                Err(_) => return None,
            }
        }
        None
    }

    #[test]
    fn captures_bursts_with_gaps_throttles_and_honours_checkpoints() {
        use crate::commands::RepoState;
        use crate::diff::tests::{fixture, write};
        use crate::snapshots::Session;
        use crate::store::Store;

        let (tmp, git) = fixture();
        let dir = tmp.path();
        let data = tempfile::tempdir().unwrap();
        let state = AppState::new(Store::new(data.path().to_path_buf()).unwrap());
        let mut session = Session::default();
        let base = session.reset(&git).unwrap();
        *state.repo.lock().unwrap() = Some(RepoState { git: git.clone(), session, _watcher: None });

        let cfg = CaptureConfig { quiet: Duration::from_millis(300), min_interval: Duration::from_millis(900) };
        let (tx, rx) = mpsc::channel();
        let _handle = start(move |e| drop(tx.send(e)), state.clone(), git.clone(), cfg).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        while rx.try_recv().is_ok() {} // events from creating the fixture
        let files = |a: &str, b: &str| -> Vec<String> {
            crate::diff::list_files(&git, a, b).unwrap().into_iter().map(|f| f.path).collect()
        };

        // Burst 1: two quick edits become one capture.
        write(dir, "a.txt", "one\ntwo\nthree\nfour\n");
        write(dir, "new.txt", "n\n");
        let c1 = next_snapshot(&rx, Duration::from_secs(5)).expect("capture #1");
        assert_eq!((c1.n, c1.source), (1, SnapshotSource::Capture));
        assert_eq!(files(&base.tree, &c1.tree), vec!["a.txt", "new.txt"]);
        assert!(c1.changed_at <= c1.created_at);

        // A pause, then burst 2: the recorded gap reflects the pause.
        std::thread::sleep(Duration::from_millis(1500));
        write(dir, "b.txt", "rewritten\n");
        let c2 = next_snapshot(&rx, Duration::from_secs(5)).expect("capture #2");
        assert_eq!(files(&c1.tree, &c2.tree), vec!["b.txt"]);
        let gap = c2.changed_at - c1.created_at;
        assert!(gap >= 1000, "gap {gap}ms should include the 1.5s pause");

        // Continuous edits for ~2.4s: throttled to roughly one capture per 0.9s.
        let t = Instant::now();
        let mut i = 0;
        while t.elapsed() < Duration::from_millis(2400) {
            write(dir, "busy.txt", &format!("edit {i}\n"));
            i += 1;
            std::thread::sleep(Duration::from_millis(150));
        }
        let mut busy = 0;
        while next_snapshot(&rx, Duration::from_millis(1500)).is_some() {
            busy += 1;
        }
        assert!((1..=4).contains(&busy), "{busy} captures during continuous edits");

        // Ignored files never become a capture.
        write(dir, "ignored.log", "build noise\n");
        assert!(next_snapshot(&rx, Duration::from_millis(1200)).is_none());

        // Checkpoint: capture right away, labelled, without waiting for quiet.
        write(dir, "c.txt", "c\n");
        let git_dir = git.git_dir().unwrap();
        std::fs::write(git_dir.join("easydiff/checkpoint"), "Stop hook: turn 3\n").unwrap();
        let cp = next_snapshot(&rx, Duration::from_secs(5)).expect("checkpoint capture");
        assert_eq!((cp.source, cp.label.as_deref()), (SnapshotSource::Checkpoint, Some("Stop hook: turn 3")));
        assert!(files(&base.tree, &cp.tree).contains(&"c.txt".to_string()));
        assert!(next_snapshot(&rx, Duration::from_millis(1200)).is_none(), "no duplicate after checkpoint");

        // Persisted for the next launch, numbered consecutively.
        let stored = state.store.snapshots(&git.root().to_string_lossy());
        let ns: Vec<u32> = stored.iter().map(|s| s.n).collect();
        assert_eq!(ns, (0..stored.len() as u32).collect::<Vec<_>>());
    }

    #[test]
    fn metadata_only_events_on_the_index_are_not_git_changes() {
        use crate::commands::RepoState;
        use crate::store::Store;
        let (tmp, git) = crate::diff::tests::fixture();
        let data = tempfile::tempdir().unwrap();
        let state = AppState::new(Store::new(data.path().to_path_buf()).unwrap());
        *state.repo.lock().unwrap() = Some(RepoState { git: git.clone(), session: Default::default(), _watcher: None });
        let (tx, rx) = mpsc::channel();
        let _h = start(move |e| drop(tx.send(e)), state, git.clone(), CaptureConfig::default()).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        while rx.try_recv().is_ok() {}
        let meta_within = |d: Duration| {
            let end = Instant::now() + d;
            while let Some(left) = end.checked_duration_since(Instant::now()) {
                if let Ok(WatchEvent::WorktreeChanged { git_meta: true }) = rx.recv_timeout(left) {
                    return true;
                }
            }
            false
        };
        let index = git.git_path("index").unwrap();
        let (cmd, args): (_, &[&str]) =
            if cfg!(target_os = "macos") { ("xattr", &["-w", "dev.easydiff.test", "1"]) } else { ("chmod", &["600"]) };
        assert!(std::process::Command::new(cmd).args(args).arg(&index).status().unwrap().success());
        assert!(!meta_within(Duration::from_millis(1500)), "metadata change reported as a git change");
        crate::diff::tests::sh(tmp.path(), &["branch", "qa-new-branch"]);
        assert!(meta_within(Duration::from_secs(5)), "new branch not reported");
    }

    #[test]
    fn reading_files_is_not_a_change() {
        use crate::commands::RepoState;
        use crate::store::Store;
        let (tmp, git) = crate::diff::tests::fixture();
        let data = tempfile::tempdir().unwrap();
        let state = AppState::new(Store::new(data.path().to_path_buf()).unwrap());
        *state.repo.lock().unwrap() = Some(RepoState { git: git.clone(), session: Default::default(), _watcher: None });
        let (tx, rx) = mpsc::channel();
        let _h = start(move |e| drop(tx.send(e)), state, git.clone(), CaptureConfig::default()).unwrap();
        // The fixture's own writes may still be arriving.
        std::thread::sleep(Duration::from_millis(3000));
        while rx.try_recv().is_ok() {}
        std::fs::read(tmp.path().join("a.txt")).unwrap();
        let event = rx.recv_timeout(Duration::from_millis(1500));
        assert!(event.is_err(), "reading a file reported as a change: {event:?}");
    }

    #[test]
    fn check_ignore_filters_gitignored_paths() {
        let (tmp, git) = crate::diff::tests::fixture();
        let root = tmp.path().canonicalize().unwrap();
        let kept = not_ignored(&git, vec![root.join("ignored.log"), root.join("a.txt")]);
        assert_eq!(kept, vec![root.join("a.txt")]);
    }

    #[test]
    fn check_ignore_keeps_tracked_files_that_match_ignore_rules() {
        let (tmp, git) = crate::diff::tests::fixture();
        let root = tmp.path().canonicalize().unwrap();
        crate::diff::tests::write(&root, "dist/app.js", "x\n");
        crate::diff::tests::sh(&root, &["add", "-f", "dist/app.js"]);
        std::fs::write(root.join(".gitignore"), "dist/\n").unwrap();
        let kept = not_ignored(&git, vec![root.join("dist/app.js"), root.join("dist/new.js")]);
        assert_eq!(kept, vec![root.join("dist/app.js")]);
    }

    #[test]
    fn check_ignore_handles_batches_larger_than_a_pipe() {
        // ~20k ignored paths print far more than a pipe buffer (64 KiB).
        let (tmp, git) = crate::diff::tests::fixture();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::write(root.join(".gitignore"), "build-output-*\n").unwrap();
        let mut paths: Vec<PathBuf> = (0..20_000).map(|i| root.join(format!("build-output-{i:05}.log"))).collect();
        paths.push(root.join("a.txt"));
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || drop(tx.send(not_ignored(&git, paths))));
        let kept = rx.recv_timeout(Duration::from_secs(20)).expect("git check-ignore deadlocked");
        assert_eq!(kept, vec![root.join("a.txt")]);
    }

    #[test]
    fn read_label_caps_large_files_and_skips_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let big = tmp.path().join("big");
        std::fs::write(&big, "a".repeat(10_000)).unwrap();
        assert_eq!(read_label(&big).unwrap().len(), 120);
        #[cfg(unix)]
        {
            let link = tmp.path().join("link");
            std::os::unix::fs::symlink(&big, &link).unwrap();
            assert!(read_label(&link).is_none());
        }
    }
}
