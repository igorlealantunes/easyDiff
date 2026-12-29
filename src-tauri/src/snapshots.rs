//! Snapshot engine: captures the working tree as a git tree object without
//! touching the user's index, HEAD or branches.
//!
//! 1. Copy the real index to `.git/easydiff/index.tmp` (keeps the stat cache).
//! 2. `GIT_INDEX_FILE=<tmp> git add -A` then `git write-tree`.
//! 3. Dedupe against the latest snapshot's tree.
//! 4. `git commit-tree -p <prev>` + `git update-ref refs/easydiff/session` so
//!    `git gc` never prunes the snapshot objects.

use crate::git::Git;
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const SESSION_REF: &str = "refs/easydiff/session";

/// Repositories opened in earlier builds may still use these paths.
const LEGACY_SESSION_REF: &str = "refs/redline/session";
const LEGACY_DIR: &str = "redline";

/// Move a previous session ref to the new name and drop the old scratch
/// directory. Cheap when there's nothing to move (one `rev-parse`).
pub fn migrate_legacy(git: &Git) -> Result<()> {
    if let Ok(commit) = git.rev_parse(LEGACY_SESSION_REF) {
        let session_ref = git.session_ref();
        if git.rev_parse(&session_ref).is_err() {
            git.update_ref(&session_ref, &commit)?;
        }
        git.delete_ref(LEGACY_SESSION_REF)?;
    }
    let old = git.git_path(LEGACY_DIR)?;
    // A real directory only: `is_dir()` follows symlinks, and the cleanup
    // below would then delete files elsewhere.
    if std::fs::symlink_metadata(&old).is_ok_and(|m| m.file_type().is_dir()) {
        // Only the app's own files live there; leave anything else alone.
        for f in ["index.tmp", "checkpoint"] {
            let _ = std::fs::remove_file(old.join(f));
        }
        let _ = std::fs::remove_dir(&old);
    }
    Ok(())
}

/// Serialises use of the temp index: the watcher and diff requests can both
/// want a working-tree snapshot at the same moment.
static TEMP_INDEX_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SnapshotSource {
    /// Automatic capture after a short quiet period (older files say "idle").
    #[serde(alias = "idle")]
    Capture,
    Checkpoint,
    Manual,
    Baseline,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Snapshot {
    pub repo_path: String,
    pub n: u32,
    pub tree: String,
    pub commit: String,
    /// Unix time in milliseconds.
    pub created_at: u64,
    /// When the first file event since the previous snapshot happened (unix ms).
    /// The quiet gap before this snapshot is `changed_at - previous.created_at`.
    /// 0 in data written before this field existed: use `created_at`.
    #[serde(default)]
    pub changed_at: u64,
    pub source: SnapshotSource,
    pub label: Option<String>,
    /// Summary of the change from the previous snapshot (0 for the baseline).
    #[serde(default)]
    pub files_changed: u32,
    #[serde(default)]
    pub additions: u32,
    #[serde(default)]
    pub deletions: u32,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Tree hash of the current working tree (tracked + untracked, non-ignored),
/// computed through a private copy of the index. While the watcher runs, a
/// tree computed since its last reported change is reused (a live refresh and
/// the capture after it would otherwise both run `git add -A`).
pub fn working_tree(git: &Git) -> Result<String> {
    let _guard = TEMP_INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // Read the generation before computing: a change reported meanwhile
    // bumps it and invalidates this result.
    let generation = git.worktree_generation();
    if let Some(tree) = generation.and_then(|g| git.cached_worktree_tree(g)) {
        return Ok(tree);
    }
    let tree = with_private_index_locked(git, |tmp| {
        // No filter drivers: `.gitattributes` + repo config must not run commands.
        git.run_with_index(tmp, ["add", "-A", "--", "."])?;
        git.run_with_index(tmp, ["write-tree"])
    })?;
    if let Some(g) = generation {
        git.store_worktree_tree(g, &tree);
    }
    Ok(tree)
}

/// Run `f` with the path of a private copy of the user's index (in a 0700
/// temp dir under `<git-dir>/easydiff`), so nothing touches the real index
/// or its lock.
pub fn with_private_index<T>(git: &Git, f: impl FnOnce(&std::path::Path) -> Result<T>) -> Result<T> {
    let _guard = TEMP_INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    with_private_index_locked(git, f)
}

fn with_private_index_locked<T>(git: &Git, f: impl FnOnce(&std::path::Path) -> Result<T>) -> Result<T> {
    let real_index = git.index_path()?;
    let dir = git.easydiff_dir()?;
    if let Ok(meta) = std::fs::symlink_metadata(&dir) {
        if meta.file_type().is_symlink() {
            bail!("refusing to use symlinked easydiff directory: {}", dir.display());
        }
    }
    std::fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
    // Private 0700 temp dir avoids symlink overwrites and multi-instance collisions.
    let scratch = tempfile::Builder::new()
        .prefix("idx-")
        .tempdir_in(&dir)
        .with_context(|| format!("creating temp index dir in {}", dir.display()))?;
    let tmp = scratch.path().join("index");
    if real_index.exists() {
        std::fs::copy(&real_index, &tmp)
            .with_context(|| format!("copying {} to {}", real_index.display(), tmp.display()))?;
    }
    f(&tmp)
}

/// Ordered list of snapshots for one repo session.
#[derive(Debug, Default, Clone)]
pub struct Session {
    pub snapshots: Vec<Snapshot>,
}

/// Build and persist a snapshot commit/ref from an already computed tree
/// without holding any app-state locks. Returns `Ok(None)` when unchanged.
pub fn build_snapshot(
    git: &Git,
    prev: Option<&Snapshot>,
    tree: String,
    source: SnapshotSource,
    label: Option<String>,
    changed_at: Option<u64>,
) -> Result<Option<Snapshot>> {
    if let Some(p) = prev {
        if p.tree == tree {
            return Ok(None);
        }
    }
    let n = prev.map(|p| p.n + 1).unwrap_or(0);
    let commit = git.commit_tree(
        &tree,
        prev.map(|p| p.commit.as_str()),
        &format!("easydiff snapshot {n}"),
    )?;
    git.update_ref(&git.session_ref(), &commit)?;
    let (files_changed, additions, deletions) = match prev {
        Some(p) => crate::diff::stat(git, &p.tree, &tree).unwrap_or((0, 0, 0)),
        None => (0, 0, 0),
    };
    let created_at = now_ms();
    Ok(Some(Snapshot {
        repo_path: git.root().to_string_lossy().into_owned(),
        n,
        tree,
        commit,
        created_at,
        changed_at: changed_at.unwrap_or(created_at).min(created_at),
        source,
        label,
        files_changed,
        additions,
        deletions,
    }))
}

impl Session {
    pub fn latest(&self) -> Option<&Snapshot> {
        self.snapshots.last()
    }

    pub fn get(&self, n: u32) -> Option<&Snapshot> {
        self.snapshots
            .get(n as usize)
            .filter(|s| s.n == n)
            .or_else(|| self.snapshots.iter().find(|s| s.n == n))
    }

    /// Take a snapshot. Returns `Ok(None)` when the tree is unchanged since
    /// the latest snapshot (built-in dedupe).
    pub fn take(
        &mut self,
        git: &Git,
        source: SnapshotSource,
        label: Option<String>,
    ) -> Result<Option<Snapshot>> {
        let tree = working_tree(git)?;
        self.record(git, tree, source, label, None)
    }

    /// Record an already computed tree as the next snapshot.
    pub fn record(
        &mut self,
        git: &Git,
        tree: String,
        source: SnapshotSource,
        label: Option<String>,
        changed_at: Option<u64>,
    ) -> Result<Option<Snapshot>> {
        let Some(snap) = build_snapshot(git, self.latest(), tree, source, label, changed_at)? else {
            return Ok(None);
        };
        self.snapshots.push(snap.clone());
        Ok(Some(snap))
    }

    /// Start a new session: numbering restarts at 0 from the current state.
    pub fn reset(&mut self, git: &Git) -> Result<Snapshot> {
        self.snapshots.clear();
        let tree = working_tree(git)?;
        let snap = self
            .record(git, tree, SnapshotSource::Baseline, None, None)?
            .expect("an empty session always records");
        Ok(snap)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::list_files;
    use crate::diff::tests::{fixture, sh, write};

    fn paths(git: &Git, a: &str, b: &str) -> Vec<String> {
        list_files(git, a, b).unwrap().into_iter().map(|f| f.path).collect()
    }

    #[test]
    fn snapshots_leave_user_index_head_and_refs_untouched() {
        let (tmp, git) = fixture();
        let dir = tmp.path();
        write(dir, "staged.txt", "s\n");
        sh(dir, &["add", "staged.txt"]);
        write(dir, "a.txt", "changed but unstaged\n");
        write(dir, "untracked.txt", "u\n");

        let index = git.git_path("index").unwrap();
        let before = std::fs::read(&index).unwrap();
        let head = git.rev_parse("HEAD").unwrap();

        let mut session = Session::default();
        session.reset(&git).unwrap();
        let status = git.run(["status", "--porcelain"]).unwrap();
        write(dir, "b.txt", "edited\n");
        let status_edited = git.run(["status", "--porcelain"]).unwrap();
        session.take(&git, SnapshotSource::Capture, None).unwrap().unwrap();

        assert_eq!(std::fs::read(&index).unwrap(), before, "user's .git/index changed");
        assert_eq!(git.rev_parse("HEAD").unwrap(), head);
        assert_eq!(git.current_branch(), "main");
        // Snapshotting doesn't stage or unstage anything.
        assert_eq!(git.run(["status", "--porcelain"]).unwrap(), status_edited);
        assert!(status.contains("A  staged.txt") && status.contains("?? untracked.txt"), "{status}");
        // The session ref keeps snapshots reachable for gc.
        assert_eq!(git.rev_parse(SESSION_REF).unwrap(), session.latest().unwrap().commit);
    }

    #[test]
    fn numbered_changes_have_the_right_diffs_and_dedupe() {
        let (tmp, git) = fixture();
        let dir = tmp.path();
        let mut session = Session::default();
        let base = session.reset(&git).unwrap();
        assert_eq!((base.n, base.source), (0, SnapshotSource::Baseline));

        // Unchanged tree: no new snapshot.
        assert!(session.take(&git, SnapshotSource::Capture, None).unwrap().is_none());

        write(dir, "a.txt", "one\ntwo\nthree\nfour\n");
        write(dir, "new.txt", "n\n");
        let c1 = session.take(&git, SnapshotSource::Capture, None).unwrap().unwrap();
        write(dir, "b.txt", "rewritten\n");
        let c2 = session.take(&git, SnapshotSource::Checkpoint, Some("Stop hook".into())).unwrap().unwrap();

        assert_eq!((c1.n, c2.n), (1, 2));
        assert_eq!((c1.files_changed, c1.additions, c1.deletions), (2, 2, 0));
        assert_eq!(c2.label.as_deref(), Some("Stop hook"));
        assert_eq!(paths(&git, &base.tree, &c1.tree), vec!["a.txt", "new.txt"]);
        assert_eq!(paths(&git, &c1.tree, &c2.tree), vec!["b.txt"]);
        // Since #1 → working tree after another edit.
        write(dir, "c.txt", "c\n");
        assert_eq!(paths(&git, &c1.tree, &working_tree(&git).unwrap()), vec!["b.txt", "c.txt"]);

        // Snapshot commits chain onto each other.
        let parent = git.rev_parse(&format!("{}^", c2.commit)).unwrap();
        assert_eq!(parent, c1.commit);

        // New session restarts numbering from the current state.
        let fresh = session.reset(&git).unwrap();
        assert_eq!((fresh.n, session.snapshots.len()), (0, 1));
    }

    #[test]
    fn migrates_a_previous_session() {
        let (_tmp, git) = crate::diff::tests::fixture();
        let mut session = Session::default();
        session.reset(&git).unwrap();
        let commit = git.rev_parse(SESSION_REF).unwrap();
        // Make it look like a repo last opened by an earlier build.
        git.update_ref(LEGACY_SESSION_REF, &commit).unwrap();
        git.run(["update-ref", "-d", SESSION_REF]).unwrap();
        let old = git.git_path(LEGACY_DIR).unwrap();
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("index.tmp"), "x").unwrap();

        migrate_legacy(&git).unwrap();
        assert_eq!(git.rev_parse(SESSION_REF).unwrap(), commit);
        assert!(git.rev_parse(LEGACY_SESSION_REF).is_err());
        assert!(!old.exists());
        migrate_legacy(&git).unwrap(); // idempotent
    }

    #[cfg(unix)]
    #[test]
    fn working_tree_does_not_overwrite_symlinked_index_tmp() {
        use std::os::unix::fs::symlink;
        let (tmp, git) = crate::diff::tests::fixture();
        let victim = tmp.path().join("victim.txt");
        std::fs::write(&victim, "keep me intact").unwrap();
        let dir = git.git_path("easydiff").unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        symlink(&victim, dir.join("index.tmp")).unwrap();

        let _tree = working_tree(&git).unwrap();
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep me intact");
    }
}
