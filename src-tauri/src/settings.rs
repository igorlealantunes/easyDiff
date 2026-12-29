//! The user-editable settings file (`settings.json`), Sublime-style: one
//! JSON object of known keys. A save is rejected unless the whole file is
//! valid: unknown keys, wrong types and out-of-range values all fail with a
//! message pointing at the problem, and the previous settings stay in force.
//! Missing keys take their defaults.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    Dark,
    Light,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum FileView {
    #[default]
    List,
    Tree,
}

pub const MIN_GAP_SECONDS: u64 = 30;
pub const MAX_GAP_SECONDS: u64 = 3600;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Settings {
    /// "dark" or "light".
    pub theme: Theme,
    /// Top bar shows the repo's full path instead of its name.
    pub show_full_path: bool,
    /// File sidebar: "list" or "tree".
    pub file_view: FileView,
    /// Branch the "Branch" view compares against (falls back to main/master if missing).
    pub base_branch: String,
    /// Quiet gap that splits review steps, in seconds (30–3600). null = automatic.
    pub step_split_gap_seconds: Option<u64>,
    /// Extension filter groups shown above the diff: name → extensions (no
    /// dot). `[]` turns a group off. Defaults come from languages.json.
    pub extension_groups: IndexMap<String, Vec<String>>,
    /// Second-row chips for a selected group: group → subgroup → path globs,
    /// in display order. The last subgroup whose patterns match wins (later
    /// ones are narrower, like Tests); the rest is "Other".
    pub subgroups: IndexMap<String, IndexMap<String, Vec<String>>>,
}

/// The chip for files no subgroup matches. `"Other": []` sets where it shows.
const OTHER: &str = "Other";

/// Default language groups and subgroups, shared with the frontend.
const LANGUAGES: &str = include_str!("../../src/lib/languages.json");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Languages {
    extension_groups: IndexMap<String, Vec<String>>,
    subgroups: IndexMap<String, IndexMap<String, Vec<String>>>,
}

fn languages() -> &'static Languages {
    static CACHE: OnceLock<Languages> = OnceLock::new();
    CACHE.get_or_init(|| serde_json::from_str(LANGUAGES).expect("languages.json is valid"))
}

impl Default for Settings {
    fn default() -> Self {
        let langs = languages();
        Self {
            theme: Theme::Dark,
            show_full_path: false,
            file_view: FileView::List,
            base_branch: "master".into(),
            step_split_gap_seconds: None,
            extension_groups: langs.extension_groups.clone(),
            subgroups: langs.subgroups.clone(),
        }
    }
}

/// Validate glob bracket expressions (e.g. reject `[z-a]`, empty `[]`, unclosed `[`).
fn validate_glob(glob: &str) -> Result<(), String> {
    let chars: Vec<char> = glob.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '[' {
            let start = i + 1;
            let mut j = start;
            if j < chars.len() && (chars[j] == '!' || chars[j] == '^') {
                j += 1;
            }
            let content_start = j;
            while j < chars.len() && chars[j] != ']' {
                j += 1;
            }
            if j == chars.len() {
                return Err(format!("unclosed `[` in pattern \"{glob}\""));
            }
            if j == content_start {
                return Err(format!("empty character class `[]` in pattern \"{glob}\""));
            }
            let mut k = content_start;
            while k < j {
                if k + 2 < j && chars[k + 1] == '-' {
                    if chars[k] > chars[k + 2] {
                        return Err(format!(
                            "invalid character range `{}-{}` in pattern \"{glob}\"",
                            chars[k],
                            chars[k + 2]
                        ));
                    }
                    k += 3;
                } else {
                    k += 1;
                }
            }
            i = j + 1;
        } else {
            i += 1;
        }
    }
    Ok(())
}

impl Settings {
    /// Parse and validate the file's text.
    pub fn parse(text: &str) -> Result<Settings, String> {
        // serde would also accept an array for a struct; the file is an object.
        if !text.trim_start().starts_with('{') {
            let _: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
            return Err("settings must be a JSON object: { \"key\": value, … }".into());
        }
        let mut s: Settings = serde_json::from_str(text).map_err(|e| e.to_string())?;
        s.validate()?;
        s.add_new_defaults();
        Ok(s)
    }

    /// Default groups the file doesn't mention yet (new languages in a later
    /// version) are added after the user's own. The user's entries win, so a
    /// default can be changed, or turned off with `[]` (subgroups: `{}`).
    fn add_new_defaults(&mut self) {
        let langs = languages();
        for (name, exts) in &langs.extension_groups {
            if !self.extension_groups.contains_key(name) {
                self.extension_groups.insert(name.clone(), exts.clone());
            }
        }
        for (name, subs) in &langs.subgroups {
            if !self.subgroups.contains_key(name) {
                self.subgroups.insert(name.clone(), subs.clone());
            }
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        let b = self.base_branch.trim();
        if b.is_empty() || b.contains(char::is_whitespace) || b.starts_with('-') {
            return Err(format!("base_branch: \"{}\" isn't a valid branch name", self.base_branch));
        }
        if let Some(g) = self.step_split_gap_seconds {
            if !(MIN_GAP_SECONDS..=MAX_GAP_SECONDS).contains(&g) {
                return Err(format!(
                    "step_split_gap_seconds must be between {MIN_GAP_SECONDS} and {MAX_GAP_SECONDS} (or null for automatic), got {g}"
                ));
            }
        }
        for (name, exts) in &self.extension_groups {
            if name.trim().is_empty() {
                return Err("extension_groups: group names can't be empty".into());
            }
            for e in exts {
                let ok = !e.is_empty() && e.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
                if !ok {
                    return Err(format!(
                        "extension_groups.{name}: \"{e}\" isn't a valid extension; write it without the dot, like \"php\""
                    ));
                }
            }
        }
        for (group, subs) in &self.subgroups {
            for (name, globs) in subs {
                if name.trim().is_empty() || name == "All" {
                    return Err(format!("subgroups.{group}: \"{name}\" can't be a subgroup name"));
                }
                if name == OTHER {
                    if !globs.is_empty() {
                        return Err(format!(
                            "subgroups.{group}.Other: only marks where Other shows; leave it empty: \"Other\": []"
                        ));
                    }
                    continue;
                }
                if globs.is_empty() {
                    return Err(format!("subgroups.{group}.{name}: list at least one path pattern"));
                }
                if globs.iter().any(|g| g.trim().is_empty()) {
                    return Err(format!("subgroups.{group}.{name}: patterns must be non-empty strings"));
                }
                for g in globs {
                    validate_glob(g).map_err(|e| format!("subgroups.{group}.{name}: {e}"))?;
                }
            }
        }
        Ok(())
    }

    pub fn to_text(&self) -> String {
        serde_json::to_string_pretty(self).expect("settings serialise") + "\n"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_roundtrip() {
        let s = Settings::default();
        assert_eq!(Settings::parse(&s.to_text()).unwrap(), s);
    }

    #[test]
    fn missing_keys_take_defaults() {
        let s = Settings::parse(r#"{ "theme": "light" }"#).unwrap();
        assert_eq!(s.theme, Theme::Light);
        assert_eq!(s.extension_groups, Settings::default().extension_groups);
    }

    #[test]
    fn rejects_mistakes() {
        let err = |t: &str| Settings::parse(t).unwrap_err();
        assert!(err(r#"{ "themee": "light" }"#).contains("unknown field `themee`"));
        assert!(err(r#"{ "theme": "blue" }"#).contains("unknown variant `blue`"));
        assert!(err(r#"{ "show_full_path": "yes" }"#).contains("expected a boolean"));
        assert!(err(r#"{ "step_split_gap_seconds": 5 }"#).contains("between 30 and 3600"));
        assert!(err(r#"{ "extension_groups": { "PHP": [".php"] } }"#).contains("without the dot"));
        assert!(err(r#"{ "theme": "dark", }"#).contains("line 1"));
        assert!(err("[]").contains("JSON object"));
        assert!(err(r#"{ "base_branch": "" }"#).contains("valid branch name"));
        assert!(err(r#"{ "subgroups": { "PHP": { "All": ["x"] } } }"#).contains("can't be a subgroup name"));
        assert!(err(r#"{ "subgroups": { "PHP": { "Other": ["x"] } } }"#).contains("leave it empty"));
        assert!(err(r#"{ "subgroups": { "PHP": { "Tests": [] } } }"#).contains("at least one path pattern"));
        assert!(err(r#"{ "subgroups": { "PHP": { "Tests": ["use[z-a]*"] } } }"#).contains("invalid character range"));
        assert!(err(r#"{ "subgroups": { "PHP": { "Tests": ["use[A-Z"] } } }"#).contains("unclosed"));
    }

    #[test]
    fn new_default_groups_join_an_older_file_and_user_entries_win() {
        let s = Settings::parse(r#"{ "extension_groups": { "PHP": ["php", "phtml"], "Python": [] }, "subgroups": { "PHP": {} } }"#).unwrap();
        let names: Vec<_> = s.extension_groups.keys().map(String::as_str).collect();
        assert_eq!(&names[..3], ["PHP", "Python", "JS/TS"]);
        assert_eq!(s.extension_groups["PHP"], ["php", "phtml"]);
        assert!(s.extension_groups["Python"].is_empty());
        assert!(s.extension_groups.contains_key("C#"));
        assert!(s.subgroups["PHP"].is_empty());
        assert!(s.subgroups.contains_key("Rust"));
    }

    #[test]
    fn keeps_group_order() {
        let s = Settings::parse(r#"{ "extension_groups": { "Zulu": ["z"], "Alpha": ["a"] } }"#).unwrap();
        assert_eq!(s.extension_groups.keys().take(2).collect::<Vec<_>>(), vec!["Zulu", "Alpha"]);
    }
}
