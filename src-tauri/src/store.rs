//! JSON persistence in the app data dir
//! (`~/Library/Application Support/dev.easydiff.app/` on macOS,
//! `~/.local/share/dev.easydiff.app/` on Linux):
//! `settings.json` (user-editable, see settings.rs), `state.json` (app
//! state such as the last repo), `snapshots.json`, `approvals.json`,
//! `comments.json`.
//! Writes are atomic: write a temp file, then rename over the target.

pub use crate::settings::Settings;
use crate::snapshots::Snapshot;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Internal app state, not meant for editing.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct AppStateFile {
    #[serde(default)]
    pub last_repo: Option<String>,
}

const SETTINGS: &str = "settings.json";

/// One approved capture: a step is approved when all its captures are, so
/// approvals survive regrouping.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Approval {
    pub repo_path: String,
    pub commit: String,
    pub approved_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Old,
    New,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Comment {
    pub id: String,
    pub scope_key: String,
    pub path: String,
    pub side: Side,
    pub start_line: u32,
    pub end_line: u32,
    pub anchor_text: String,
    pub body: String,
    pub created_at: u64,
    pub updated_at: u64,
    /// For comments written on a review step: the snapshot commits of the
    /// range it was written on, so it follows the code when steps regroup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_commit: Option<String>,
}

#[derive(Default)]
struct StoreData {
    state: AppStateFile,
    snapshots: Vec<Snapshot>,
    approvals: Vec<Approval>,
    comments: Vec<Comment>,
}

pub struct Store {
    dir: PathBuf,
    /// In-memory cache + write serialisation for the internal JSON files.
    data: Mutex<StoreData>,
    /// Serialises writes to `settings.json`.
    settings_lock: Mutex<()>,
    /// Last valid settings; used while the file on disk is invalid.
    settings: Mutex<Settings>,
}

impl Store {
    pub fn new(dir: PathBuf) -> Result<Self> {
        std::fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
        let data = StoreData {
            state: load_file(&dir.join("state.json")),
            // An unavailable repository could be on an unmounted drive.
            snapshots: load_file(&dir.join("snapshots.json")),
            approvals: load_file(&dir.join("approvals.json")),
            comments: load_file(&dir.join("comments.json")),
        };
        let store = Self {
            dir,
            data: Mutex::new(data),
            settings_lock: Mutex::new(()),
            settings: Mutex::new(Settings::default()),
        };
        store.migrate_legacy_settings();
        if let Ok(s) = store.reload_settings() {
            *store.settings.lock().unwrap_or_else(|e| e.into_inner()) = s;
        }
        Ok(store)
    }

    /// Before settings.json was user-editable it held `last_repo`, `idle_ms`
    /// and `group_gap_ms`. Move `last_repo` to state.json and rewrite the
    /// file with the new keys.
    fn migrate_legacy_settings(&self) {
        let Ok(text) = std::fs::read_to_string(self.path(SETTINGS)) else { return };
        let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(&text) else { return };
        if !["last_repo", "idle_ms", "group_gap_ms"].iter().any(|k| map.contains_key(*k)) {
            return;
        }
        if let Some(repo) = map.get("last_repo").and_then(|v| v.as_str()) {
            let _ = self.set_last_repo(repo);
        }
        let mut s = Settings::default();
        if let Some(ms) = map.get("group_gap_ms").and_then(|v| v.as_u64()) {
            s.step_split_gap_seconds = Some((ms / 1000).clamp(crate::settings::MIN_GAP_SECONDS, crate::settings::MAX_GAP_SECONDS));
        }
        let _ = write_atomic(&self.path(SETTINGS), s.to_text().as_bytes());
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    fn save<T: Serialize>(&self, name: &str, value: &T) -> Result<()> {
        write_atomic(&self.path(name), &serde_json::to_vec(value)?)
    }

    // ----- settings -----

    /// The settings in force (the last valid version of the file).
    pub fn settings(&self) -> Settings {
        self.settings.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn settings_path(&self) -> PathBuf {
        self.path(SETTINGS)
    }

    /// The file's text as it is on disk (defaults if it doesn't exist yet).
    pub fn settings_text(&self) -> String {
        std::fs::read_to_string(self.path(SETTINGS)).unwrap_or_else(|_| Settings::default().to_text())
    }

    /// Re-read the file. On error the previous settings stay in force.
    pub fn reload_settings(&self) -> std::result::Result<Settings, String> {
        let s = Settings::parse(&self.settings_text())?;
        *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = s.clone();
        Ok(s)
    }

    /// Validate and save the user's text verbatim (keeps their formatting).
    pub fn save_settings_text(&self, text: &str) -> std::result::Result<Settings, String> {
        let s = Settings::parse(text)?;
        let _g = self.settings_lock.lock().unwrap_or_else(|e| e.into_inner());
        write_atomic(&self.path(SETTINGS), text.as_bytes()).map_err(|e| format!("{e:#}"))?;
        *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = s.clone();
        Ok(s)
    }

    /// Save settings changed from the UI (theme toggle, slider, …).
    pub fn set_settings(&self, s: &Settings) -> std::result::Result<(), String> {
        s.validate()?;
        self.save_settings_text(&s.to_text()).map(|_| ())
    }

    pub fn last_repo(&self) -> Option<String> {
        self.data.lock().unwrap_or_else(|e| e.into_inner()).state.last_repo.clone()
    }

    pub fn set_last_repo(&self, root: &str) -> Result<()> {
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = data.state.clone();
        next.last_repo = Some(root.to_string());
        self.save("state.json", &next)?;
        data.state = next;
        Ok(())
    }

    // ----- snapshots (all repos in one file, filtered by repo_path) -----

    pub fn snapshots(&self, repo: &str) -> Vec<Snapshot> {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data.snapshots.iter().filter(|s| s.repo_path == repo).cloned().collect()
    }

    /// Replace the stored session for one repo.
    pub fn set_snapshots(&self, repo: &str, snaps: &[Snapshot]) -> Result<()> {
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = data.snapshots.clone();
        next.retain(|s| s.repo_path != repo);
        next.extend_from_slice(snaps);
        self.save("snapshots.json", &next)?;
        data.snapshots = next;
        Ok(())
    }

    // ----- approvals -----

    pub fn approvals(&self, repo: &str) -> Vec<String> {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data.approvals
            .iter()
            .filter(|a| a.repo_path == repo)
            .map(|a| a.commit.clone())
            .collect()
    }

    pub fn set_approved(&self, repo: &str, commits: &[String], approved: bool, now: u64) -> Result<()> {
        let set: HashSet<&str> = commits.iter().map(String::as_str).collect();
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = data.approvals.clone();
        next.retain(|a| !(a.repo_path == repo && set.contains(a.commit.as_str())));
        if approved {
            next.extend(commits.iter().map(|c| Approval {
                repo_path: repo.to_string(),
                commit: c.clone(),
                approved_at: now,
            }));
        }
        self.save("approvals.json", &next)?;
        data.approvals = next;
        Ok(())
    }

    // ----- comments -----

    pub fn comments(&self, scope_key: &str) -> Vec<Comment> {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data.comments.iter().filter(|c| c.scope_key == scope_key).cloned().collect()
    }

    pub fn upsert_comment(&self, c: Comment) -> Result<Comment> {
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = data.comments.clone();
        match next.iter_mut().find(|x| x.id == c.id) {
            Some(existing) => *existing = c.clone(),
            None => next.push(c.clone()),
        }
        self.save("comments.json", &next)?;
        data.comments = next;
        Ok(c)
    }

    pub fn delete_comment(&self, id: &str) -> Result<()> {
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = data.comments.clone();
        next.retain(|c| c.id != id);
        self.save("comments.json", &next)?;
        data.comments = next;
        Ok(())
    }

    pub fn delete_comments(&self, ids: &[String]) -> Result<()> {
        let ids: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = data.comments.clone();
        next.retain(|c| !ids.contains(c.id.as_str()));
        self.save("comments.json", &next)?;
        data.comments = next;
        Ok(())
    }

    pub fn clear_comments(&self, scope_key: &str) -> Result<()> {
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = data.comments.clone();
        next.retain(|c| c.scope_key != scope_key);
        self.save("comments.json", &next)?;
        data.comments = next;
        Ok(())
    }
}

fn load_file<T: DeserializeOwned + Default>(p: &Path) -> T {
    match std::fs::read(p) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            eprintln!("easydiff: ignoring unreadable {}: {e}", p.display());
            T::default()
        }),
        Err(_) => T::default(),
    }
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let mut tmp = tempfile::NamedTempFile::new_in(parent)
        .with_context(|| format!("creating temp file in {}", parent.display()))?;
    tmp.write_all(bytes)
        .with_context(|| format!("writing temp file for {}", path.display()))?;
    tmp.as_file()
        .sync_all()
        .with_context(|| format!("syncing temp file for {}", path.display()))?;
    tmp.persist(path)
        .map_err(|e| e.error)
        .with_context(|| format!("renaming into {}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn comment(id: &str, scope: &str) -> Comment {
        Comment {
            id: id.into(),
            scope_key: scope.into(),
            path: "a.txt".into(),
            side: Side::New,
            start_line: 1,
            end_line: 2,
            anchor_text: "x".into(),
            body: "fix".into(),
            created_at: 1,
            updated_at: 1,
            base_commit: None,
            target_commit: None,
        }
    }

    #[test]
    fn approvals_roundtrip_per_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path().to_path_buf()).unwrap();
        let c = |s: &str| s.to_string();
        store.set_approved("/r", &[c("a"), c("b"), c("c")], true, 1).unwrap();
        store.set_approved("/other", &[c("a")], true, 1).unwrap();
        store.set_approved("/r", &[c("b")], false, 2).unwrap();
        // Approving twice doesn't duplicate.
        store.set_approved("/r", &[c("a")], true, 3).unwrap();
        let store = Store::new(tmp.path().to_path_buf()).unwrap();
        let mut got = store.approvals("/r");
        got.sort();
        assert_eq!(got, vec!["a", "c"]);
        assert_eq!(store.approvals("/other"), vec!["a"]);
    }

    #[test]
    fn legacy_settings_migrate_and_invalid_edits_are_refused() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("settings.json"), r#"{"idle_ms":4000,"group_gap_ms":120000,"last_repo":"/r"}"#).unwrap();
        let store = Store::new(tmp.path().to_path_buf()).unwrap();
        assert_eq!(store.last_repo().as_deref(), Some("/r"));
        assert_eq!(store.settings().step_split_gap_seconds, Some(120));
        assert!(Settings::parse(&store.settings_text()).is_ok(), "file rewritten with the new keys");

        // A bad save changes nothing, on disk or in memory.
        let before = store.settings_text();
        assert!(store.save_settings_text(r#"{ "theme": "purple" }"#).is_err());
        assert_eq!(store.settings_text(), before);
        assert_eq!(store.settings().step_split_gap_seconds, Some(120));

        // A good save keeps the user's text verbatim.
        let text = "{\n  \"theme\": \"light\"\n}\n";
        assert_eq!(store.save_settings_text(text).unwrap().theme, crate::settings::Theme::Light);
        assert_eq!(store.settings_text(), text);

        // Broken file on disk (edited outside the app): reload fails, previous settings stay.
        std::fs::write(store.settings_path(), "{ nope").unwrap();
        assert!(store.reload_settings().is_err());
        assert_eq!(store.settings().theme, crate::settings::Theme::Light);
    }

    #[test]
    fn old_snapshots_still_load() {
        let snap: Snapshot = serde_json::from_str(
            r#"{"repo_path":"/r","n":1,"tree":"t","commit":"c","created_at":5,"source":"idle","label":null}"#,
        )
        .unwrap();
        assert_eq!((snap.source, snap.changed_at), (crate::snapshots::SnapshotSource::Capture, 0));
    }

    #[test]
    fn snapshots_survive_an_unavailable_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("unmounted").to_string_lossy().into_owned();
        let snapshots = serde_json::json!([{
            "repo_path": path,
            "n": 1,
            "tree": "t",
            "commit": "c",
            "created_at": 5,
            "source": "capture"
        }]);
        std::fs::write(tmp.path().join("snapshots.json"), snapshots.to_string()).unwrap();
        let store = Store::new(tmp.path().to_path_buf()).unwrap();
        assert_eq!(store.snapshots(&path).len(), 1);
    }

    #[test]
    fn comments_roundtrip_and_persist() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path().to_path_buf()).unwrap();
        store.upsert_comment(comment("1", "s")).unwrap();
        store.upsert_comment(comment("2", "s")).unwrap();
        store.upsert_comment(comment("3", "other")).unwrap();
        let mut edited = comment("2", "s");
        edited.body = "edited".into();
        store.upsert_comment(edited).unwrap();

        // A fresh store over the same dir sees the same data (app restart).
        let store = Store::new(tmp.path().to_path_buf()).unwrap();
        let s = store.comments("s");
        assert_eq!(s.len(), 2);
        assert_eq!(s.iter().find(|c| c.id == "2").unwrap().body, "edited");
        store.delete_comment("1").unwrap();
        assert_eq!(store.comments("s").len(), 1);
        store.clear_comments("s").unwrap();
        assert!(store.comments("s").is_empty());
        assert_eq!(store.comments("other").len(), 1);
        assert!(!tmp.path().join("comments.json.tmp").exists());
    }

    #[test]
    fn failed_save_does_not_mutate_in_memory_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path().to_path_buf()).unwrap();
        store.upsert_comment(comment("1", "s")).unwrap();
        // Replace comments.json with a directory so persisting fails.
        let path = tmp.path().join("comments.json");
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();

        assert!(store.upsert_comment(comment("2", "s")).is_err());
        assert_eq!(store.comments("s").len(), 1);
        assert_eq!(store.comments("s")[0].id, "1");
    }
}
