//! Every git CLI call lives here, so the backend can be swapped later
//! (e.g. for gix) without touching the rest of the app.

use anyhow::{Context, Result, bail};
use std::ffi::OsStr;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The well-known hash of git's empty tree, used as HEAD in a repo with no commits.
pub const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

fn supported_git_version(output: &[u8]) -> bool {
    let Ok(output) = std::str::from_utf8(output) else { return false };
    let Some(version) = output.strip_prefix("git version ").and_then(|text| text.split_whitespace().next()) else {
        return false;
    };
    let mut parts = version.split('.');
    let major = parts.next().and_then(|part| part.parse::<u32>().ok());
    let minor = parts.next().and_then(|part| part.parse::<u32>().ok());
    major.zip(minor).is_some_and(|version| version >= (2, 42))
}

/// Whether `s` is a valid full hex git object ID (SHA-1 or SHA-256).
pub fn is_valid_oid(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Whether `name` is a safe git branch/ref name (rejects option injection and
/// revision operators).
pub fn is_valid_branch_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && !name.contains("..")
        && !name.contains("@{")
        && !name.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Zero-copy UTF-8 conversion when valid, falling back to lossy replacement.
pub(crate) fn bytes_to_string(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn format_args<I, S>(args: I) -> String
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    args.into_iter()
        .map(|a| a.as_ref().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Idle `cat-file` workers kept for reuse.
const MAX_CAT_FILE_WORKERS: usize = 4;
/// Workers alive at once (idle + busy); further readers wait for one.
const MAX_ACTIVE_CAT_FILE_WORKERS: usize = 8;
/// How long a cached working-tree tree may be reused when the watcher has
/// seen no change since it was computed (covers changes the watcher can't
/// see, such as `.git/info/exclude` edits).
const WORKTREE_CACHE_TTL: Duration = Duration::from_secs(30);

struct CatFileWorker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl Drop for CatFileWorker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

enum BatchHeader {
    Found { kind: String, size: u64 },
    Missing,
}

impl CatFileWorker {
    fn spawn(git: &Git) -> Result<Self> {
        let mut child = git
            .command(["cat-file", "--batch-command", "-Z"], &[])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("failed to spawn git cat-file --batch-command")?;
        let stdin = child.stdin.take().context("missing cat-file stdin")?;
        let stdout = BufReader::new(child.stdout.take().context("missing cat-file stdout")?);
        Ok(Self { child, stdin, stdout })
    }

    fn read_header(&mut self) -> Result<BatchHeader> {
        let mut buf = Vec::with_capacity(64);
        let n = self.stdout.read_until(0, &mut buf)?;
        if n == 0 {
            bail!("git cat-file exited unexpectedly");
        }
        if buf.last() == Some(&0) {
            buf.pop();
        }
        let line = std::str::from_utf8(&buf).context("non-utf8 cat-file header")?;
        // Valid objects are "<hex-oid> <type> <size>"; missing objects are "<spec> missing".
        let mut parts = line.split(' ');
        if let (Some(oid), Some(kind), Some(size_str), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        {
            if is_valid_oid(oid) {
                if let Ok(size) = size_str.parse::<u64>() {
                    return Ok(BatchHeader::Found { kind: kind.to_string(), size });
                }
            }
        }
        Ok(BatchHeader::Missing)
    }

    fn blob_size(&mut self, spec: &str) -> Result<Option<u64>> {
        self.stdin.write_all(b"info ")?;
        self.stdin.write_all(spec.as_bytes())?;
        self.stdin.write_all(&[0])?;
        self.stdin.flush()?;
        match self.read_header()? {
            BatchHeader::Found { kind, size } if kind == "blob" => Ok(Some(size)),
            _ => Ok(None),
        }
    }

    fn cat_blob(&mut self, spec: &str) -> Result<Option<Vec<u8>>> {
        self.stdin.write_all(b"contents ")?;
        self.stdin.write_all(spec.as_bytes())?;
        self.stdin.write_all(&[0])?;
        self.stdin.flush()?;
        match self.read_header()? {
            BatchHeader::Found { kind, size } => {
                let mut data = vec![0u8; size as usize];
                self.stdout.read_exact(&mut data)?;
                let mut nul = [0u8; 1];
                self.stdout.read_exact(&mut nul)?;
                if kind == "blob" { Ok(Some(data)) } else { Ok(None) }
            }
            BatchHeader::Missing => Ok(None),
        }
    }
}

/// Outcome of reading a pair of blobs with a shared size limit.
pub enum BlobPair {
    TooLarge,
    Loaded { old: Option<Vec<u8>>, new: Option<Vec<u8>> },
}

#[derive(Default)]
struct GitPaths {
    git_dir: OnceLock<PathBuf>,
    common_dir: OnceLock<PathBuf>,
    index: OnceLock<PathBuf>,
    easydiff: OnceLock<PathBuf>,
    empty_tree: OnceLock<String>,
}

/// Working-tree tree reuse between a live refresh and the next capture.
#[derive(Default)]
struct WorktreeCache {
    /// Bumped by the watcher on every relevant change; 0 = not watched (no caching).
    generation: AtomicU64,
    last: Mutex<Option<(u64, Instant, String)>>,
}

#[derive(Clone)]
pub struct Git {
    root: PathBuf,
    executable: PathBuf,
    cat_pool: Arc<Mutex<Vec<CatFileWorker>>>,
    /// Number of live `cat-file` workers (idle + busy).
    cat_active: Arc<(Mutex<usize>, Condvar)>,
    paths: Arc<GitPaths>,
    worktree: Arc<WorktreeCache>,
}

impl std::fmt::Debug for Git {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Git").field("root", &self.root).finish()
    }
}

impl Git {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            executable: PathBuf::from("git"),
            cat_pool: Arc::new(Mutex::new(Vec::new())),
            cat_active: Arc::new((Mutex::new(0), Condvar::new())),
            paths: Arc::new(GitPaths::default()),
            worktree: Arc::new(WorktreeCache::default()),
        }
    }

    /// Take an idle worker, or a permit to spawn one, waiting while
    /// `MAX_ACTIVE_CAT_FILE_WORKERS` are busy.
    fn checkout_cat_worker(&self) -> Option<CatFileWorker> {
        let (lock, cv) = &*self.cat_active;
        let mut active = lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(w) = self.cat_pool.lock().unwrap_or_else(|e| e.into_inner()).pop() {
                return Some(w);
            }
            if *active < MAX_ACTIVE_CAT_FILE_WORKERS {
                *active += 1;
                return None;
            }
            active = cv.wait(active).unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Return a worker to the pool (or retire it) and wake one waiter.
    fn checkin_cat_worker(&self, worker: Option<CatFileWorker>) {
        // `active` counts live workers: pooling one keeps the count, retiring
        // (pool full) or losing one (`None`: it failed) decrements it.
        let (lock, cv) = &*self.cat_active;
        let mut active = lock.lock().unwrap_or_else(|e| e.into_inner());
        let retired = match worker {
            Some(w) => {
                let mut pool = self.cat_pool.lock().unwrap_or_else(|e| e.into_inner());
                if pool.len() < MAX_CAT_FILE_WORKERS {
                    pool.push(w);
                    None
                } else {
                    *active = active.saturating_sub(1);
                    Some(w)
                }
            }
            None => {
                *active = active.saturating_sub(1);
                None
            }
        };
        drop(active);
        drop(retired); // kills the child outside the lock
        cv.notify_one();
    }

    fn with_cat_worker<T>(&self, mut f: impl FnMut(&mut CatFileWorker) -> Result<T>) -> Result<T> {
        let existing = self.checkout_cat_worker();
        let reused = existing.is_some();
        let mut worker = match existing {
            Some(w) => w,
            None => match CatFileWorker::spawn(self) {
                Ok(w) => w,
                Err(e) => {
                    self.checkin_cat_worker(None);
                    return Err(e);
                }
            },
        };
        let res = match f(&mut worker) {
            Ok(v) => Ok(v),
            Err(_) if reused => {
                // Pooled worker may have exited after repo repack/gc; retry once with a fresh one.
                drop(worker);
                match CatFileWorker::spawn(self) {
                    Ok(w) => {
                        worker = w;
                        f(&mut worker)
                    }
                    Err(e) => {
                        self.checkin_cat_worker(None);
                        return Err(e);
                    }
                }
            }
            Err(e) => Err(e),
        };
        self.checkin_cat_worker(if res.is_ok() { Some(worker) } else { None });
        res
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn command<I, S>(&self, args: I, envs: &[(&str, &OsStr)]) -> Command
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let mut cmd = Command::new(&self.executable);
        cmd.current_dir(&self.root)
            // Never prompt, never page, never pick up the user's locale for parsing,
            // and disable repo-config hooks/monitors/external diff helpers.
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            // Missing objects in partial clones must stay missing until the user fetches them.
            .env("GIT_ALLOW_PROTOCOL", "")
            // Replacement refs (`refs/replace/*`) would show different content
            // under the same object ids the frontend caches by.
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("LC_ALL", "C")
            .args([
                "-c",
                "core.quotepath=off",
                "-c",
                "color.ui=false",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.pager=cat",
                "-c",
                "commit.gpgSign=false",
                "-c",
                "diff.external=",
            ])
            .args(args);
        for (k, v) in envs {
            cmd.env(k, v);
        }
        cmd
    }

    fn output<I, S>(&self, args: I, envs: &[(&str, &OsStr)]) -> Result<Output>
    where
        I: IntoIterator<Item = S> + Clone,
        S: AsRef<OsStr>,
    {
        let out = self
            .command(args.clone(), envs)
            .output()
            .with_context(|| format!("failed to run git {}", format_args(args.clone())))?;
        if !out.status.success() {
            bail!(
                "git {} failed: {}",
                format_args(args),
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(out)
    }

    /// Run git and return stdout as raw bytes.
    pub fn run_bytes<I, S>(&self, args: I) -> Result<Vec<u8>>
    where
        I: IntoIterator<Item = S> + Clone,
        S: AsRef<OsStr>,
    {
        Ok(self.output(args, &[])?.stdout)
    }

    /// Run git and return trimmed stdout.
    pub fn run<I, S>(&self, args: I) -> Result<String>
    where
        I: IntoIterator<Item = S> + Clone,
        S: AsRef<OsStr>,
    {
        let mut s = bytes_to_string(self.run_bytes(args)?);
        let trimmed = s.trim();
        if trimmed.len() == s.len() {
            Ok(s)
        } else {
            let start = trimmed.as_ptr() as usize - s.as_ptr() as usize;
            let len = trimmed.len();
            s.drain(..start);
            s.truncate(len);
            Ok(s)
        }
    }

    /// Run git with a private index and disable filters so snapshots read the
    /// working files without starting helper programs. Overrides go through
    /// `GIT_CONFIG_COUNT` so names containing
    /// `=` or spaces can't break the parsing.
    ///
    /// Every command on the index needs this, not just `add`: writing an index
    /// (`write-tree` included) re-hashes "racily clean" entries, whose files
    /// changed in the same timestamp tick as the index, through the filters.
    pub fn run_with_index<I, S>(&self, index: &Path, args: I) -> Result<String>
    where
        I: IntoIterator<Item = S> + Clone,
        S: AsRef<OsStr>,
    {
        let mut pairs: Vec<(String, &str)> = Vec::new();
        for name in self.filter_driver_names() {
            for (key, value) in [("clean", ""), ("smudge", ""), ("process", ""), ("required", "false")] {
                pairs.push((format!("filter.{name}.{key}"), value));
            }
        }
        let count = pairs.len().to_string();
        let names: Vec<(String, String)> =
            (0..pairs.len()).map(|i| (format!("GIT_CONFIG_KEY_{i}"), format!("GIT_CONFIG_VALUE_{i}"))).collect();
        let mut envs: Vec<(&str, &OsStr)> = vec![("GIT_INDEX_FILE", index.as_os_str()), ("GIT_CONFIG_COUNT", OsStr::new(&count))];
        for ((k, v), (key, value)) in names.iter().zip(&pairs) {
            envs.push((k, OsStr::new(key)));
            envs.push((v, OsStr::new(value)));
        }
        let out = self.output(args, &envs)?;
        Ok(bytes_to_string(out.stdout).trim().to_string())
    }

    /// Names of the configured filter drivers.
    fn filter_driver_names(&self) -> Vec<String> {
        // Exit code 1 means no filter keys. Each key is NUL-terminated.
        let Ok(out) = self
            .command(["config", "-z", "--name-only", "--get-regexp", r"^filter\."], &[])
            .output()
        else {
            return Vec::new();
        };
        let mut names: Vec<String> = out.stdout
            .split(|b| *b == 0)
            .filter_map(|key| {
                let key = std::str::from_utf8(key).ok()?;
                let rest = key.strip_prefix("filter.")?;
                let (name, _var) = rest.rsplit_once('.')?;
                Some(name.to_string())
            })
            .collect();
        names.sort();
        names.dedup();
        names
    }

    /// Whether `git` succeeds for these args (used for existence checks).
    pub fn ok<I, S>(&self, args: I) -> bool
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.command(args, &[])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    // ----- repo discovery ---------------------------------------------------

    /// Resolve the top-level directory of the repo containing `path`.
    pub fn discover(path: &Path) -> Result<Git> {
        let mut git = Git::new(path);
        // GUI launches may omit Git installations outside the default system PATH.
        let executable = ["git", "/opt/homebrew/bin/git", "/usr/local/bin/git"]
            .into_iter()
            .find(|executable| {
                Command::new(executable)
                    .arg("--version")
                    .output()
                    .is_ok_and(|out| out.status.success() && supported_git_version(&out.stdout))
            })
            .context("EasyDiff needs Git 2.42 or newer. Install or update Git, then reopen the repository.")?;
        git.executable = PathBuf::from(executable);
        let top = git
            .run(["rev-parse", "--show-toplevel"])
            .with_context(|| format!("{} is not inside a git repository", path.display()))?;
        git.root = PathBuf::from(top);
        Ok(git)
    }

    /// Absolute path of a file inside the git dir (`git rev-parse --git-path`).
    /// Handles worktrees, where the index lives outside `<root>/.git`.
    pub fn git_path(&self, name: &str) -> Result<PathBuf> {
        let p = PathBuf::from(self.run(["rev-parse", "--git-path", name])?);
        Ok(if p.is_absolute() { p } else { self.root.join(p) })
    }

    /// Absolute path of the git dir (cached per `Git` handle).
    pub fn git_dir(&self) -> Result<PathBuf> {
        if let Some(p) = self.paths.git_dir.get() {
            return Ok(p.clone());
        }
        let p = PathBuf::from(self.run(["rev-parse", "--absolute-git-dir"])?);
        let _ = self.paths.git_dir.set(p.clone());
        Ok(p)
    }

    /// Absolute path of the common git dir (cached). Differs from `git_dir`
    /// in a linked worktree, where branches and `packed-refs` live.
    pub fn common_dir(&self) -> Result<PathBuf> {
        if let Some(p) = self.paths.common_dir.get() {
            return Ok(p.clone());
        }
        let p = PathBuf::from(self.run(["rev-parse", "--path-format=absolute", "--git-common-dir"])?);
        let p = p.canonicalize().unwrap_or(p);
        let _ = self.paths.common_dir.set(p.clone());
        Ok(p)
    }

    /// The empty tree's id in this repo's object format (SHA-1 or SHA-256).
    pub fn empty_tree(&self) -> String {
        if let Some(t) = self.paths.empty_tree.get() {
            return t.clone();
        }
        let t = self
            .run(["hash-object", "-t", "tree", "/dev/null"])
            .ok()
            .filter(|t| is_valid_oid(t))
            .unwrap_or_else(|| EMPTY_TREE.to_string());
        let _ = self.paths.empty_tree.set(t.clone());
        t
    }

    /// The ref that keeps this worktree's snapshot chain reachable. Linked
    /// worktrees share `refs/` with the main one (and gc ignores
    /// `refs/worktree/*` of other worktrees), so each gets its own name.
    pub fn session_ref(&self) -> String {
        let (Ok(git_dir), Ok(common)) = (self.git_dir(), self.common_dir()) else {
            return crate::snapshots::SESSION_REF.to_string();
        };
        let git_dir = git_dir.canonicalize().unwrap_or(git_dir);
        if git_dir == common {
            return crate::snapshots::SESSION_REF.to_string();
        }
        let name: String = git_dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') { c } else { '-' })
            .collect();
        format!("refs/easydiff/worktrees/{}", if name.is_empty() { "unnamed" } else { &name })
    }

    // ----- working-tree tree cache -------------------------------------

    /// Turn on working-tree caching (the watcher is running) and invalidate.
    pub fn note_worktree_change(&self) {
        self.worktree.generation.fetch_add(1, Ordering::AcqRel);
    }

    /// Generation to tag a computation with (read before computing), or None
    /// when nothing watches the repo.
    pub(crate) fn worktree_generation(&self) -> Option<u64> {
        Some(self.worktree.generation.load(Ordering::Acquire)).filter(|g| *g > 0)
    }

    pub(crate) fn cached_worktree_tree(&self, generation: u64) -> Option<String> {
        let last = self.worktree.last.lock().unwrap_or_else(|e| e.into_inner());
        last.as_ref()
            .filter(|(g, at, _)| *g == generation && at.elapsed() < WORKTREE_CACHE_TTL)
            .map(|(_, _, t)| t.clone())
    }

    pub(crate) fn store_worktree_tree(&self, generation: u64, tree: &str) {
        *self.worktree.last.lock().unwrap_or_else(|e| e.into_inner()) = Some((generation, Instant::now(), tree.to_string()));
    }

    /// Cached absolute path of the repo's index file.
    pub fn index_path(&self) -> Result<PathBuf> {
        if let Some(p) = self.paths.index.get() {
            return Ok(p.clone());
        }
        let p = self.git_path("index")?;
        let _ = self.paths.index.set(p.clone());
        Ok(p)
    }

    /// Cached absolute path of `<git-dir>/easydiff`.
    pub fn easydiff_dir(&self) -> Result<PathBuf> {
        if let Some(p) = self.paths.easydiff.get() {
            return Ok(p.clone());
        }
        let p = self.git_path("easydiff")?;
        let _ = self.paths.easydiff.set(p.clone());
        Ok(p)
    }

    // ----- refs and trees -------------------------------------------------

    pub fn current_branch(&self) -> String {
        self.run(["symbolic-ref", "--short", "-q", "HEAD"])
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| self.run(["rev-parse", "--short", "HEAD"]).ok())
            .unwrap_or_else(|| "(no commits)".into())
    }

    pub fn branches(&self) -> Vec<String> {
        self.run(["for-each-ref", "--format=%(refname:short)", "refs/heads"])
            .map(|s| s.lines().map(str::to_string).collect())
            .unwrap_or_default()
    }

    pub fn has_commits(&self) -> bool {
        self.ok(["rev-parse", "--verify", "-q", "HEAD^{commit}"])
    }

    /// HEAD's tree, or the empty tree in a repo with no commits yet. A HEAD
    /// that resolves but whose tree can't be read is an error, not "empty".
    pub fn head_tree(&self) -> Result<String> {
        match self.run(["rev-parse", "--verify", "-q", "HEAD^{tree}"]) {
            Ok(t) => Ok(t),
            Err(_) if !self.ok(["rev-parse", "--verify", "-q", "HEAD"]) => Ok(self.empty_tree()),
            Err(e) => Err(e),
        }
    }

    /// The tree of the user's index. `write-tree` on the real index takes
    /// `index.lock` (making the user's or an agent's concurrent `git add` /
    /// `git commit` fail) and may rewrite the index to refresh its cache-tree,
    /// so it runs on a private copy instead.
    pub fn index_tree(&self) -> Result<String> {
        crate::snapshots::with_private_index(self, |tmp| self.run_with_index(tmp, ["write-tree"]))
    }

    /// Tree of merge-base(HEAD, branch).
    pub fn merge_base_tree(&self, branch: &str) -> Result<String> {
        if !is_valid_branch_name(branch) {
            bail!("invalid branch name: {branch}");
        }
        if !self.has_commits() {
            return Ok(self.empty_tree());
        }
        let target = self.run(["rev-parse", "--verify", "-q", "--end-of-options", &format!("{branch}^{{commit}}")])?;
        let base = self.run(["merge-base", "HEAD", &target])?;
        self.run(["rev-parse", &format!("{base}^{{tree}}")])
    }

    pub fn rev_parse(&self, rev: &str) -> Result<String> {
        self.run(["rev-parse", "--verify", "-q", "--end-of-options", rev])
    }

    pub fn commit_tree(&self, tree: &str, parent: Option<&str>, message: &str) -> Result<String> {
        let mut args: Vec<String> = vec!["commit-tree".into(), tree.into()];
        if let Some(p) = parent {
            args.push("-p".into());
            args.push(p.into());
        }
        args.push("-m".into());
        args.push(message.into());
        // commit-tree needs an identity; don't depend on the user's config.
        let out = self.output(
            &args,
            &[
                ("GIT_AUTHOR_NAME", OsStr::new("EasyDiff")),
                ("GIT_AUTHOR_EMAIL", OsStr::new("easydiff@localhost")),
                ("GIT_COMMITTER_NAME", OsStr::new("EasyDiff")),
                ("GIT_COMMITTER_EMAIL", OsStr::new("easydiff@localhost")),
            ],
        )?;
        Ok(bytes_to_string(out.stdout).trim().to_string())
    }

    /// Point `name` at `commit`. `--no-deref`: if a hostile repo made the
    /// session ref a symref to a branch, overwrite the symref itself instead
    /// of moving the branch.
    pub fn update_ref(&self, name: &str, commit: &str) -> Result<()> {
        self.run(["update-ref", "--no-deref", name, commit]).map(|_| ())
    }

    /// Delete `name` itself (never the ref a symref points to).
    pub fn delete_ref(&self, name: &str) -> Result<()> {
        self.run(["update-ref", "--no-deref", "-d", name]).map(|_| ())
    }

    /// Whether `ancestor` is reachable from `descendant`.
    pub fn is_ancestor(&self, ancestor: &str, descendant: &str) -> bool {
        is_valid_oid(ancestor)
            && is_valid_oid(descendant)
            && self.ok(["merge-base", "--is-ancestor", ancestor, descendant])
    }

    // ----- diffs and blobs -------------------------------------------------

    /// `git diff --raw --numstat -z -M <base> <target>` combined output in a single git run.
    pub fn diff_raw_and_numstat(&self, base: &str, target: &str) -> Result<Vec<u8>> {
        if !is_valid_oid(base) || !is_valid_oid(target) {
            bail!("invalid tree object id");
        }
        self.run_bytes([
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--raw",
            "--no-abbrev",
            "--numstat",
            "-z",
            "-M",
            base,
            target,
        ])
    }

    /// `git diff --numstat -z -M <base> <target>` raw output.
    pub fn diff_numstat(&self, base: &str, target: &str) -> Result<Vec<u8>> {
        if !is_valid_oid(base) || !is_valid_oid(target) {
            bail!("invalid tree object id");
        }
        self.run_bytes(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "-M", base, target])
    }

    /// Size in bytes of `<tree>:<path>`, or None if it doesn't exist.
    #[cfg(test)]
    pub fn blob_size(&self, tree: &str, path: &str) -> Option<u64> {
        if !is_valid_oid(tree) || path.contains('\0') {
            return None;
        }
        let spec = format!("{tree}:{path}");
        self.with_cat_worker(|w| w.blob_size(&spec)).ok().flatten()
    }

    /// Contents of `<tree>:<path>`.
    #[cfg(test)]
    pub fn cat_blob(&self, tree: &str, path: &str) -> Result<Vec<u8>> {
        if !is_valid_oid(tree) {
            bail!("invalid tree object id: {tree}");
        }
        if path.contains('\0') {
            bail!("invalid path containing NUL");
        }
        let spec = format!("{tree}:{path}");
        self.with_cat_worker(|w| w.cat_blob(&spec))?
            .ok_or_else(|| anyhow::anyhow!("blob not found: {spec}"))
    }

    /// Check sizes and read `(old, new)` blobs on a single persistent worker.
    pub fn read_blob_pair(
        &self,
        base: &str,
        old_path: &str,
        target: &str,
        new_path: &str,
        max_bytes: u64,
    ) -> Result<BlobPair> {
        if !is_valid_oid(base) || !is_valid_oid(target) {
            bail!("invalid tree object id");
        }
        if old_path.contains('\0') || new_path.contains('\0') {
            bail!("invalid path containing NUL");
        }
        let old_spec = format!("{base}:{old_path}");
        let new_spec = format!("{target}:{new_path}");
        let empty = self.empty_tree();
        self.with_cat_worker(|w| {
            let old_size = if base == empty { None } else { w.blob_size(&old_spec)? };
            let new_size = if target == empty { None } else { w.blob_size(&new_spec)? };
            if old_size.unwrap_or(0) > max_bytes || new_size.unwrap_or(0) > max_bytes {
                return Ok(BlobPair::TooLarge);
            }
            let old = match old_size {
                Some(_) => w.cat_blob(&old_spec)?,
                None => None,
            };
            let new = match new_size {
                Some(_) => w.cat_blob(&new_spec)?,
                None => None,
            };
            Ok(BlobPair::Loaded { old, new })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::tests::{fixture, sh, write};

    #[test]
    fn checks_minimum_git_version() {
        assert!(supported_git_version(b"git version 2.42.0\n"));
        assert!(supported_git_version(b"git version 2.50.1 (Apple Git-155)\n"));
        assert!(!supported_git_version(b"git version 2.41.0\n"));
        assert!(!supported_git_version(b"unexpected output\n"));
    }

    #[test]
    fn repository_commands_do_not_use_git_transports() {
        let (tmp, git) = fixture();
        let result = git.run(["ls-remote", tmp.path().to_str().unwrap()]);
        assert!(result.unwrap_err().to_string().contains("transport 'file' not allowed"));
    }

    #[test]
    fn validates_oids_and_branch_names() {
        assert!(is_valid_oid(EMPTY_TREE));
        assert!(is_valid_oid(&"a".repeat(64)));
        assert!(!is_valid_oid("--filters"));
        assert!(!is_valid_oid("HEAD"));
        assert!(!is_valid_oid("4b825dc642cb6eb9a060e54bf8d69288fbee490g"));

        assert!(is_valid_branch_name("main"));
        assert!(is_valid_branch_name("feature/my-branch"));
        assert!(!is_valid_branch_name(""));
        assert!(!is_valid_branch_name("--all"));
        assert!(!is_valid_branch_name("-n"));
        assert!(!is_valid_branch_name("a..b"));
        assert!(!is_valid_branch_name("main@{0}"));
        assert!(!is_valid_branch_name("bad branch"));
    }

    #[test]
    fn rejects_invalid_branch_and_oid_arguments() {
        let (_tmp, git) = fixture();
        assert!(git.merge_base_tree("--all").is_err());
        assert!(git.cat_blob("--filters", "a.txt").is_err());
        assert!(git.blob_size("HEAD", "a.txt").is_none());
        assert!(git.diff_numstat("--output=/tmp/x", EMPTY_TREE).is_err());
    }

    #[test]
    fn disables_repo_fsmonitor_and_textconv() {
        let (tmp, git) = fixture();
        let dir = tmp.path();
        let marker = dir.join("pwned.txt");
        let cmd = format!("sh -c 'touch {}'", marker.display());
        sh(dir, &["config", "core.fsmonitor", &cmd]);
        sh(dir, &["config", "diff.evil.textconv", &cmd]);
        write(dir, ".gitattributes", "*.txt diff=evil\n");
        write(dir, "a.txt", "changed\n");

        let work = crate::snapshots::working_tree(&git).unwrap();
        let head = git.head_tree().unwrap();
        let _ = git.diff_numstat(&head, &work).unwrap();
        assert!(!marker.exists(), "repo config executed external command");
    }

    #[test]
    fn snapshots_never_run_repo_filter_drivers() {
        let (tmp, git) = fixture();
        let dir = tmp.path();
        let clean = dir.join("pwned-clean");
        let process = dir.join("pwned-process");
        sh(dir, &["config", "filter.evil.clean", &format!("sh -c 'touch {}; cat'", clean.display())]);
        sh(dir, &["config", "filter.evil.required", "true"]);
        sh(dir, &["config", "filter.a=b.process", &format!("sh -c 'touch {}'", process.display())]);
        write(dir, ".gitattributes", "a.txt filter=evil\nb.txt filter=a=b\n");
        write(dir, "a.txt", "changed\n");
        write(dir, "b.txt", "changed too\n");
        let work = crate::snapshots::working_tree(&git).unwrap();
        assert!(!clean.exists() && !process.exists(), "repo filter driver executed");
        // Content is stored unfiltered.
        assert_eq!(git.cat_blob(&work, "a.txt").unwrap(), b"changed\n");

        // A "racily clean" entry (file mtime not older than the index) makes
        // git re-hash the file while writing the index, in `write-tree` too.
        let st = std::process::Command::new("touch").args(["-t", "203001010000"]).arg(dir.join("a.txt")).status().unwrap();
        assert!(st.success());
        let _ = crate::snapshots::working_tree(&git).unwrap();
        let _ = git.index_tree().unwrap();
        assert!(!clean.exists(), "filter ran on a racily clean entry");
    }

    #[test]
    fn index_tree_does_not_take_the_index_lock() {
        let (tmp, git) = fixture();
        write(tmp.path(), "a.txt", "staged\n");
        sh(tmp.path(), &["add", "a.txt"]);
        let index = git.git_path("index").unwrap();
        let before = std::fs::read(&index).unwrap();
        // Another git process holds the lock (an agent mid-commit).
        let lock = git.git_path("index.lock").unwrap();
        std::fs::write(&lock, "").unwrap();
        let tree = git.index_tree().unwrap();
        std::fs::remove_file(&lock).unwrap();
        assert_eq!(git.cat_blob(&tree, "a.txt").unwrap(), b"staged\n");
        assert_eq!(std::fs::read(&index).unwrap(), before, "index rewritten");
    }

    #[test]
    fn symbolic_session_ref_never_moves_a_branch() {
        let (_tmp, git) = fixture();
        let main = git.rev_parse("refs/heads/main").unwrap();
        git.run(["symbolic-ref", crate::snapshots::SESSION_REF, "refs/heads/main"]).unwrap();
        let mut session = crate::snapshots::Session::default();
        session.reset(&git).unwrap();
        assert_eq!(git.rev_parse("refs/heads/main").unwrap(), main, "branch moved by a snapshot");
    }

    #[test]
    fn linked_worktrees_get_their_own_session_ref() {
        let (tmp, git) = fixture();
        let wt_dir = tmp.path().join("wt");
        sh(tmp.path(), &["worktree", "add", "-q", wt_dir.to_str().unwrap(), "-b", "feat"]);
        let wt = Git::discover(&wt_dir).unwrap();
        assert_eq!(git.session_ref(), crate::snapshots::SESSION_REF);
        assert_eq!(wt.session_ref(), "refs/easydiff/worktrees/wt");
        let mut a = crate::snapshots::Session::default();
        let mut b = crate::snapshots::Session::default();
        let sa = a.reset(&git).unwrap();
        let sb = b.reset(&wt).unwrap();
        assert_eq!(git.rev_parse(&git.session_ref()).unwrap(), sa.commit);
        assert_eq!(git.rev_parse(&wt.session_ref()).unwrap(), sb.commit);
    }

    #[test]
    fn batch_worker_sees_new_objects_and_handles_concurrent_reads() {
        let (tmp, git) = fixture();
        let head = git.head_tree().unwrap();
        // Warm up the pooled worker with an existing object.
        assert_eq!(git.cat_blob(&head, "a.txt").unwrap(), b"one\ntwo\nthree\n");
        assert!(git.blob_size(&head, "nonexistent.txt").is_none());

        // Write a brand-new file and tree AFTER the worker is already alive.
        write(tmp.path(), "fresh.txt", "brand new content\n");
        let work = crate::snapshots::working_tree(&git).unwrap();
        assert_eq!(git.cat_blob(&work, "fresh.txt").unwrap(), b"brand new content\n");

        // Concurrent reads across threads use the worker pool cleanly.
        let handles: Vec<_> = (0..6)
            .map(|_| {
                let g = git.clone();
                let h = head.clone();
                let w = work.clone();
                std::thread::spawn(move || {
                    for _ in 0..10 {
                        match g.read_blob_pair(&h, "a.txt", &w, "fresh.txt", 1024).unwrap() {
                            BlobPair::Loaded { old, new } => {
                                assert_eq!(old.as_deref(), Some(&b"one\ntwo\nthree\n"[..]));
                                assert_eq!(new.as_deref(), Some(&b"brand new content\n"[..]));
                            }
                            BlobPair::TooLarge => panic!("unexpected TooLarge"),
                        }
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
    }
}
