//! Tauri commands. Every command is async and runs git on a blocking
//! thread, so the UI never waits on the main thread.

use crate::diff::{self, DiffSummary, FileContents};
use crate::git::Git;
use crate::snapshots::{self, SESSION_REF, Session, Snapshot, SnapshotSource};
use crate::store::{Comment, Settings, Store};
use crate::watcher::{self, WatcherHandle};
use anyhow::{Result, anyhow};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
pub struct RepoInfo {
    pub root: String,
    pub name: String,
    pub branch: String,
    pub branches: Vec<String>,
    pub default_base: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DiffMode {
    Uncommitted,
    Staged,
    Branch { name: String },
    /// Snapshot `from` → snapshot `to` (a review step is `from` = the capture
    /// just before the step, `to` = its last capture).
    Range { from: u32, to: u32 },
    Since { n: u32 },
}

pub struct RepoState {
    pub git: Git,
    pub session: Session,
    /// Dropped (and the watcher stopped) when another repo is opened.
    pub _watcher: Option<WatcherHandle>,
}

/// Shared app state. Fields are `Arc`s so they can move into blocking tasks.
/// Lock hierarchy (always acquire in this order): `open_lock` -> `session_lock` -> `repo`.
#[derive(Clone)]
pub struct AppState {
    pub store: Arc<Store>,
    pub repo: Arc<Mutex<Option<RepoState>>>,
    /// Serialises repo switches so concurrent `open_repo` calls can't race.
    pub open_lock: Arc<Mutex<()>>,
    /// Serialises snapshot recording / session resets without holding `repo` across git/disk I/O.
    pub session_lock: Arc<Mutex<()>>,
    /// Signals when launch-time background repo reopen has finished.
    startup_ready: Arc<(Mutex<bool>, Condvar)>,
}

impl AppState {
    pub fn new(store: Store) -> Self {
        Self {
            store: Arc::new(store),
            repo: Arc::new(Mutex::new(None)),
            open_lock: Arc::new(Mutex::new(())),
            session_lock: Arc::new(Mutex::new(())),
            startup_ready: Arc::new((Mutex::new(true), Condvar::new())),
        }
    }

    pub fn begin_startup_reopen(&self) {
        let (lock, _) = &*self.startup_ready;
        *lock.lock().unwrap_or_else(|e| e.into_inner()) = false;
    }

    pub fn finish_startup_reopen(&self) {
        let (lock, cv) = &*self.startup_ready;
        *lock.lock().unwrap_or_else(|e| e.into_inner()) = true;
        cv.notify_all();
    }

    fn wait_startup_reopen(&self) {
        let (lock, cv) = &*self.startup_ready;
        let mut ready = lock.lock().unwrap_or_else(|e| e.into_inner());
        while !*ready {
            ready = cv.wait(ready).unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Take a snapshot of the repo at `root`, if it's still the open one.
    /// All git subprocesses and disk I/O run outside `self.repo`, so other
    /// commands (`get_diff`, `get_file_contents`, `list_snapshots`, …) never block.
    pub fn take_snapshot(
        &self,
        git: &Git,
        root: &Path,
        source: SnapshotSource,
        label: Option<String>,
        changed_at: Option<u64>,
    ) -> Result<Option<Snapshot>> {
        // Hold the session lock while computing the tree too: otherwise a tree
        // computed earlier could be recorded after a newer one (a watcher
        // capture racing a manual snapshot or a new session), making a capture
        // that silently reverts changes.
        let _sess = self.session_lock.lock().unwrap_or_else(|e| e.into_inner());
        let tree = snapshots::working_tree(git)?;
        let prev = {
            let guard = self.repo.lock().unwrap_or_else(|e| e.into_inner());
            let Some(repo) = guard.as_ref().filter(|r| r.git.root() == root) else {
                return Ok(None);
            };
            repo.session.latest().cloned()
        };
        let Some(snap) = snapshots::build_snapshot(git, prev.as_ref(), tree, source, label, changed_at)? else {
            return Ok(None);
        };
        let all = {
            let mut guard = self.repo.lock().unwrap_or_else(|e| e.into_inner());
            let Some(repo) = guard.as_mut().filter(|r| r.git.root() == root) else {
                return Ok(None);
            };
            repo.session.snapshots.push(snap.clone());
            repo.session.snapshots.clone()
        };
        self.store.set_snapshots(&root.to_string_lossy(), &all)?;
        Ok(Some(snap))
    }

    /// The open repo's git handle (cloned, lock released).
    fn git(&self) -> Result<Git> {
        let guard = self.repo.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|r| r.git.clone()).ok_or_else(|| anyhow!("no repository is open"))
    }
}

type CmdResult<T> = std::result::Result<T, String>;

async fn blocking<T, F>(f: F) -> CmdResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

pub fn repo_info(git: &Git) -> RepoInfo {
    let branches = git.branches();
    let default_base = ["main", "master"]
        .into_iter()
        .find(|b| branches.iter().any(|x| x == b))
        .map(str::to_string)
        .or_else(|| branches.first().cloned());
    RepoInfo {
        root: git.root().to_string_lossy().into_owned(),
        name: git
            .root()
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        branch: git.current_branch(),
        branches,
        default_base,
    }
}

/// Resume the stored session for this repo if its snapshot chain is still
/// intact, otherwise start a new one with baseline #0.
fn load_session(state: &AppState, git: &Git, root: &str) -> Result<Session> {
    if let Err(e) = snapshots::migrate_legacy(git) {
        eprintln!("easydiff: could not migrate the previous session: {e:#}");
    }
    let stored = state.store.snapshots(root);
    let session_ref = git.session_ref();
    // Linked worktrees used to share `refs/easydiff/session`: adopt it if it
    // still ends this worktree's stored chain.
    if session_ref != SESSION_REF && git.rev_parse(&session_ref).is_err() {
        if let (Some(last), Ok(shared)) = (stored.last(), git.rev_parse(SESSION_REF)) {
            if shared == last.commit {
                git.update_ref(&session_ref, &last.commit)?;
            }
        }
    }
    // Intact when the ref is at the last stored snapshot, or ahead of it (a
    // snapshot whose commit was written but whose JSON save failed or was
    // skipped by a repo switch: the next capture chains from the stored one).
    let intact = stored.last().is_some_and(|last| {
        git.rev_parse(&session_ref)
            .is_ok_and(|c| c == last.commit || git.is_ancestor(&last.commit, &c))
    });
    let mut session = Session::default();
    if intact {
        session.snapshots = stored;
        // Pick up anything that changed while EasyDiff was closed.
        session.take(git, SnapshotSource::Capture, Some("while EasyDiff was closed".into()))?;
    } else {
        session.reset(git)?;
    }
    state.store.set_snapshots(root, &session.snapshots)?;
    Ok(session)
}

#[derive(Debug, Clone, Serialize)]
struct WorktreeChangedPayload {
    git_meta: bool,
}

/// Open (or switch to) a repo. Shared by the command and launch-time reopen.
pub fn open_repo_blocking(app: &AppHandle, state: &AppState, path: &str) -> Result<RepoInfo> {
    let _open_guard = state.open_lock.lock().unwrap_or_else(|e| e.into_inner());
    let git = Git::discover(Path::new(path))?;
    let info = repo_info(&git);
    // No capture of the previous repo may publish while it is swapped out.
    let _sess = state.session_lock.lock().unwrap_or_else(|e| e.into_inner());
    // Stop the previous repo's watcher before doing any work on the new one,
    // but put it back if the new one can't be opened: the UI still shows it.
    let previous = state.repo.lock().unwrap_or_else(|e| e.into_inner()).take();
    let session = match load_session(state, &git, &info.root) {
        Ok(s) => s,
        Err(e) => {
            if let Some(prev) = previous {
                *state.repo.lock().unwrap_or_else(|e| e.into_inner()) = Some(prev);
            }
            return Err(e);
        }
    };
    drop(previous);
    let app_handle = app.clone();
    let emit = move |e: watcher::WatchEvent| {
        use tauri::Emitter;
        let _ = match e {
            watcher::WatchEvent::SnapshotCreated(s) => app_handle.emit(watcher::EVENT_SNAPSHOT_CREATED, s),
            watcher::WatchEvent::WorktreeChanged { git_meta } => {
                app_handle.emit(watcher::EVENT_WORKTREE_CHANGED, WorktreeChangedPayload { git_meta })
            }
        };
    };
    let watcher = watcher::start(emit, state.clone(), git.clone(), watcher::CaptureConfig::default())
        .map_err(|e| eprintln!("easydiff: file watching disabled: {e:#}"))
        .ok();
    state.store.set_last_repo(&info.root)?;
    *state.repo.lock().unwrap_or_else(|e| e.into_inner()) =
        Some(RepoState { git, session, _watcher: watcher });
    Ok(info)
}

/// Resolve a diff mode to (base tree, target tree, base label, target label).
fn resolve_mode(state: &AppState, git: &Git, mode: &DiffMode) -> Result<(String, String, String, String)> {
    Ok(match mode {
        DiffMode::Uncommitted => (
            git.head_tree()?,
            snapshots::working_tree(git)?,
            "HEAD".into(),
            "working tree".into(),
        ),
        DiffMode::Staged => (git.head_tree()?, git.index_tree()?, "HEAD".into(), "index".into()),
        DiffMode::Branch { name } => (
            git.merge_base_tree(name)?,
            snapshots::working_tree(git)?,
            format!("merge-base with {name}"),
            "working tree".into(),
        ),
        DiffMode::Range { from, to } => {
            let guard = state.repo.lock().unwrap_or_else(|e| e.into_inner());
            let session = &guard.as_ref().ok_or_else(|| anyhow!("no repository is open"))?.session;
            let get = |n: u32| session.get(n).cloned().ok_or_else(|| anyhow!("no snapshot #{n}"));
            let (a, b) = (get(*from)?, get(*to)?);
            (a.tree, b.tree, format!("snapshot #{from}"), format!("snapshot #{to}"))
        }
        DiffMode::Since { n } => {
            let snap = {
                let guard = state.repo.lock().unwrap_or_else(|e| e.into_inner());
                let session = &guard.as_ref().ok_or_else(|| anyhow!("no repository is open"))?.session;
                session.get(*n).cloned().ok_or_else(|| anyhow!("no snapshot #{n}"))?
            };
            (snap.tree, snapshots::working_tree(git)?, format!("snapshot #{n}"), "working tree".into())
        }
    })
}

#[tauri::command]
pub async fn open_repo(app: AppHandle, state: tauri::State<'_, AppState>, path: String) -> CmdResult<RepoInfo> {
    let state = state.inner().clone();
    blocking(move || open_repo_blocking(&app, &state, &path)).await
}

#[tauri::command]
pub async fn list_snapshots(state: tauri::State<'_, AppState>) -> CmdResult<Vec<Snapshot>> {
    let guard = state.repo.lock().unwrap_or_else(|e| e.into_inner());
    Ok(guard.as_ref().map(|r| r.session.snapshots.clone()).unwrap_or_default())
}

/// Manual snapshot. Returns null when nothing changed since the latest one.
#[tauri::command]
pub async fn take_snapshot(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    label: Option<String>,
) -> CmdResult<Option<Snapshot>> {
    let state = state.inner().clone();
    blocking(move || {
        let git = state.git()?;
        let root = git.root().to_path_buf();
        let snap = state.take_snapshot(&git, &root, SnapshotSource::Manual, label, None)?;
        if let Some(s) = &snap {
            use tauri::Emitter;
            let _ = app.emit(watcher::EVENT_SNAPSHOT_CREATED, s);
        }
        Ok(snap)
    })
    .await
}

/// Reset numbering: the current state becomes baseline #0.
#[tauri::command]
pub async fn new_session(state: tauri::State<'_, AppState>) -> CmdResult<Snapshot> {
    let state = state.inner().clone();
    blocking(move || {
        let _sess = state.session_lock.lock().unwrap_or_else(|e| e.into_inner());
        let git = state.git()?;
        let root = git.root().to_path_buf();
        let tree = snapshots::working_tree(&git)?;
        let snap = snapshots::build_snapshot(&git, None, tree, SnapshotSource::Baseline, None, None)?
            .expect("baseline snapshot always records");
        {
            let mut guard = state.repo.lock().unwrap_or_else(|e| e.into_inner());
            let repo = guard
                .as_mut()
                .filter(|r| r.git.root() == root)
                .ok_or_else(|| anyhow!("no repository is open"))?;
            repo.session.snapshots.clear();
            repo.session.snapshots.push(snap.clone());
        }
        state.store.set_snapshots(&root.to_string_lossy(), std::slice::from_ref(&snap))?;
        Ok(snap)
    })
    .await
}

/// The currently open repo, if any (reopened from settings on launch).
#[tauri::command]
pub async fn current_repo(state: tauri::State<'_, AppState>) -> CmdResult<Option<RepoInfo>> {
    let state = state.inner().clone();
    blocking(move || {
        state.wait_startup_reopen();
        Ok(state.git().ok().map(|g| repo_info(&g)))
    })
    .await
}

#[tauri::command]
pub async fn get_diff(state: tauri::State<'_, AppState>, mode: DiffMode) -> CmdResult<DiffSummary> {
    let state = state.inner().clone();
    blocking(move || {
        let git = state.git()?;
        let (base, target, base_label, target_label) = resolve_mode(&state, &git, &mode)?;
        diff::summary(&git, &base, &target, base_label, target_label)
    })
    .await
}

/// Lightweight `(files, additions, deletions)` counts for a snapshot range
/// without serialising the full file list.
#[tauri::command]
pub async fn get_range_stat(state: tauri::State<'_, AppState>, from: u32, to: u32) -> CmdResult<diff::RangeStat> {
    let state = state.inner().clone();
    blocking(move || {
        let git = state.git()?;
        let (base, target, _, _) = resolve_mode(&state, &git, &DiffMode::Range { from, to })?;
        let (files, additions, deletions) = diff::stat(&git, &base, &target)?;
        Ok(diff::RangeStat { files, additions, deletions })
    })
    .await
}

#[tauri::command]
pub async fn get_file_contents(
    state: tauri::State<'_, AppState>,
    base_tree: String,
    target_tree: String,
    path: String,
    old_path: Option<String>,
) -> CmdResult<FileContents> {
    let state = state.inner().clone();
    blocking(move || {
        let git = state.git()?;
        diff::file_contents(&git, &base_tree, &target_tree, &path, old_path.as_deref())
    })
    .await
}

/// Bumped by every search: an older one still streaming stops and kills its git.
static SEARCH_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[tauri::command]
pub async fn search_diff(
    state: tauri::State<'_, AppState>,
    base_tree: String,
    target_tree: String,
    query: String,
    case_sensitive: bool,
) -> CmdResult<Vec<String>> {
    let state = state.inner().clone();
    blocking(move || {
        let git = state.git()?;
        use std::sync::atomic::Ordering;
        let generation = SEARCH_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
        let cancelled = || SEARCH_GENERATION.load(Ordering::Acquire) != generation;
        diff::search_changed_lines(&git, &base_tree, &target_tree, &query, case_sensitive, &cancelled)
    })
    .await
}

#[derive(Serialize)]
pub struct SettingsFile {
    pub path: String,
    pub text: String,
}

#[tauri::command]
pub async fn get_settings(state: tauri::State<'_, AppState>) -> CmdResult<Settings> {
    Ok(state.store.settings())
}

/// Save settings changed from the UI.
#[tauri::command]
pub async fn set_settings(state: tauri::State<'_, AppState>, s: Settings) -> CmdResult<()> {
    let store = state.store.clone();
    blocking(move || store.set_settings(&s).map_err(|e| anyhow!(e))).await
}

#[tauri::command]
pub async fn read_settings_file(state: tauri::State<'_, AppState>) -> CmdResult<SettingsFile> {
    let store = state.store.clone();
    blocking(move || {
        Ok(SettingsFile {
            path: store.settings_path().to_string_lossy().into_owned(),
            text: store.settings_text(),
        })
    })
    .await
}

/// Validate without saving (live feedback in the editor).
#[tauri::command]
pub async fn check_settings(text: String) -> CmdResult<Settings> {
    Settings::parse(&text)
}

/// Save the editor's text if (and only if) it is valid.
#[tauri::command]
pub async fn save_settings_file(state: tauri::State<'_, AppState>, text: String) -> CmdResult<Settings> {
    let store = state.store.clone();
    blocking(move || store.save_settings_text(&text).map_err(|e| anyhow!(e))).await
}

#[tauri::command]
pub async fn reset_settings(state: tauri::State<'_, AppState>) -> CmdResult<SettingsFile> {
    let store = state.store.clone();
    blocking(move || {
        let text = Settings::default().to_text();
        store.save_settings_text(&text).map_err(|e| anyhow!(e))?;
        Ok(SettingsFile { path: store.settings_path().to_string_lossy().into_owned(), text })
    })
    .await
}

/// Re-read the file after an outside edit; errors keep the previous settings.
#[tauri::command]
pub async fn reload_settings(state: tauri::State<'_, AppState>) -> CmdResult<Settings> {
    let store = state.store.clone();
    blocking(move || store.reload_settings().map_err(|e| anyhow!(e))).await
}

/// Command that opens a file in the user's default text editor.
fn text_editor() -> std::process::Command {
    if cfg!(target_os = "macos") {
        let mut cmd = std::process::Command::new("/usr/bin/open");
        cmd.args(["-t", "--"]);
        cmd
    } else {
        std::process::Command::new("xdg-open")
    }
}

/// Open settings.json in the default text editor.
#[tauri::command]
pub async fn open_settings_file(state: tauri::State<'_, AppState>) -> CmdResult<()> {
    let state = state.inner().clone();
    blocking(move || {
        let path = state.store.settings_path();
        if !path.exists() {
            state.store.save_settings_text(&state.store.settings_text()).map_err(|e| anyhow!(e))?;
        }
        let status = text_editor().arg(&path).status()?;
        if status.success() { Ok(()) } else { Err(anyhow!("couldn't open {}", path.display())) }
    })
    .await
}

// ----- comments -----

#[tauri::command]
pub async fn list_comments(state: tauri::State<'_, AppState>, scope_key: String) -> CmdResult<Vec<Comment>> {
    Ok(state.store.comments(&scope_key))
}

#[tauri::command]
pub async fn upsert_comment(state: tauri::State<'_, AppState>, c: Comment) -> CmdResult<Comment> {
    let store = state.store.clone();
    blocking(move || store.upsert_comment(c)).await
}

#[tauri::command]
pub async fn delete_comment(state: tauri::State<'_, AppState>, id: String) -> CmdResult<()> {
    let store = state.store.clone();
    blocking(move || store.delete_comment(&id)).await
}

/// Delete several comments in one write (clearing a step's view: step
/// comments share one scope, so clearing the scope would delete every step's).
#[tauri::command]
pub async fn delete_comments(state: tauri::State<'_, AppState>, ids: Vec<String>) -> CmdResult<()> {
    let store = state.store.clone();
    blocking(move || store.delete_comments(&ids)).await
}

#[tauri::command]
pub async fn clear_comments(state: tauri::State<'_, AppState>, scope_key: String) -> CmdResult<()> {
    let store = state.store.clone();
    blocking(move || store.clear_comments(&scope_key)).await
}

// ----- approvals -----

#[tauri::command]
pub async fn list_approvals(state: tauri::State<'_, AppState>) -> CmdResult<Vec<String>> {
    let git = state.git().map_err(|e| format!("{e:#}"))?;
    Ok(state.store.approvals(&git.root().to_string_lossy()))
}

/// Mark capture commits as approved (or not). A step is approved when all
/// of its captures are.
#[tauri::command]
pub async fn set_approved(state: tauri::State<'_, AppState>, commits: Vec<String>, approved: bool) -> CmdResult<()> {
    let state = state.inner().clone();
    blocking(move || {
        let git = state.git()?;
        state.store.set_approved(&git.root().to_string_lossy(), &commits, approved, snapshots::now_ms())
    })
    .await
}

// ----- voice -----

/// Start OS speech recognition; text arrives as `dictation` events. Sync, so
/// so the desktop shell runs it on the main thread.
#[tauri::command]
pub fn start_dictation(app: AppHandle) -> CmdResult<()> {
    crate::dictation::start(app)
}

#[tauri::command]
pub fn stop_dictation() {
    crate::dictation::stop();
}
