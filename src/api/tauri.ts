// Calls and events for the desktop backend. The browser preview uses the sample data in ./mock.ts.

export type FileStatus = 'added' | 'deleted' | 'modified' | 'renamed' | 'copied' | 'typechange';

export interface RepoInfo {
  root: string;
  name: string;
  branch: string;
  branches: string[];
  default_base: string | null;
}

export type DiffMode =
  | { kind: 'uncommitted' }
  | { kind: 'staged' }
  | { kind: 'branch'; name: string }
  /** Snapshot `from` → snapshot `to`. A review step is a range. */
  | { kind: 'range'; from: number; to: number }
  | { kind: 'since'; n: number };

export interface FileEntry {
  path: string;
  old_path: string | null;
  status: FileStatus;
  additions: number;
  deletions: number;
  is_binary: boolean;
  /** Full blob ids of both sides (zeros when a side doesn't exist); absent from the mock. */
  old_oid?: string;
  new_oid?: string;
}

export interface DiffSummary {
  base_tree: string;
  target_tree: string;
  base_label: string;
  target_label: string;
  files: FileEntry[];
  total_additions: number;
  total_deletions: number;
}

export interface FileContentsResult {
  old: string | null;
  new: string | null;
  /** Set when contents were skipped: 'binary' | 'too_large' | 'submodule'. */
  skipped: string | null;
}

export type SnapshotSource = 'capture' | 'checkpoint' | 'manual' | 'baseline';

export interface Snapshot {
  repo_path: string;
  n: number;
  tree: string;
  commit: string;
  created_at: number; // unix ms
  /** First file event since the previous snapshot (unix ms); 0 in old data. */
  changed_at: number;
  source: SnapshotSource;
  label: string | null;
  files_changed: number;
  additions: number;
  deletions: number;
}

export type Side = 'old' | 'new';

export interface Comment {
  id: string;
  scope_key: string;
  path: string;
  side: Side;
  start_line: number;
  end_line: number;
  anchor_text: string;
  body: string;
  created_at: number;
  updated_at: number;
  /** For comments written on a review step: its base and target snapshot commits. */
  base_commit?: string | null;
  target_commit?: string | null;
}

/** The user-editable settings.json (validated by the backend). */
export interface Settings {
  theme: 'dark' | 'light';
  show_full_path: boolean;
  file_view: 'list' | 'tree';
  /** Branch the "Branch" view compares against (falls back to main/master). */
  base_branch: string;
  /** Quiet gap that splits review steps, seconds (30–3600); null = automatic. */
  step_split_gap_seconds: number | null;
  /** Filter groups above the diff: name → extensions without the dot. */
  extension_groups: Record<string, string[]>;
  /** Second-row chips for a selected group: group → subgroup → path globs, in display order (last match wins, the rest is "Other"). */
  subgroups: Record<string, Record<string, string[]>>;
}

export interface SettingsFile {
  path: string;
  text: string;
}

/** Live speech-to-text: partial/final text while listening, then ended. */
export interface DictationEvent {
  text: string | null;
  final: boolean;
  ended: boolean;
  error: string | null;
}

export interface RangeStat {
  files: number;
  additions: number;
  deletions: number;
}

export interface Api {
  openRepo(path: string): Promise<RepoInfo>;
  currentRepo(): Promise<RepoInfo | null>;
  pickRepo(): Promise<string | null>;
  listSnapshots(): Promise<Snapshot[]>;
  takeSnapshot(label?: string): Promise<Snapshot | null>;
  newSession(): Promise<Snapshot>;
  getDiff(mode: DiffMode): Promise<DiffSummary>;
  /** Lightweight counts for a snapshot range (when available). */
  getRangeStat?(from: number, to: number): Promise<RangeStat>;
  getFileContents(baseTree: string, targetTree: string, path: string, oldPath: string | null): Promise<FileContentsResult>;
  /** Search changed lines directly in the backend (when available). */
  searchDiff?(baseTree: string, targetTree: string, query: string, caseSensitive: boolean): Promise<string[]>;
  listApprovals(): Promise<string[]>;
  setApproved(commits: string[], approved: boolean): Promise<void>;
  listComments(scopeKey: string): Promise<Comment[]>;
  upsertComment(c: Comment): Promise<Comment>;
  deleteComment(id: string): Promise<void>;
  /** Delete several comments in one write (when available). */
  deleteComments?(ids: string[]): Promise<void>;
  clearComments(scopeKey: string): Promise<void>;
  getSettings(): Promise<Settings>;
  setSettings(s: Settings): Promise<void>;
  readSettingsFile(): Promise<SettingsFile>;
  /** Resolves with the parsed settings, rejects with the validation error. */
  checkSettings(text: string): Promise<Settings>;
  saveSettingsFile(text: string): Promise<Settings>;
  resetSettings(): Promise<SettingsFile>;
  reloadSettings(): Promise<Settings>;
  openSettingsFile(): Promise<void>;
  /** Open an https: or mailto: link in the default app. */
  writeClipboard(text: string): Promise<void>;
  /** Start OS speech recognition; results arrive through onDictation. */
  startDictation(): Promise<void>;
  stopDictation(): Promise<void>;
  onDictation(cb: (e: DictationEvent) => void): Promise<() => void>;
  onSnapshotCreated(cb: (s: Snapshot) => void): Promise<() => void>;
  onWorktreeChanged(cb: (e: { git_meta: boolean }) => void): Promise<() => void>;
}

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

async function tauriApi(): Promise<Api> {
  const { invoke } = await import('@tauri-apps/api/core');
  const { listen } = await import('@tauri-apps/api/event');
  return {
    openRepo: (path) => invoke('open_repo', { path }),
    currentRepo: () => invoke('current_repo'),
    pickRepo: async () => {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({ directory: true, multiple: false, title: 'Open a git repository' });
      return typeof picked === 'string' ? picked : null;
    },
    listSnapshots: () => invoke('list_snapshots'),
    takeSnapshot: (label) => invoke('take_snapshot', { label: label ?? null }),
    newSession: () => invoke('new_session'),
    getDiff: (mode) => invoke('get_diff', { mode }),
    getRangeStat: (from, to) => invoke('get_range_stat', { from, to }),
    getFileContents: (baseTree, targetTree, path, oldPath) =>
      invoke('get_file_contents', { baseTree, targetTree, path, oldPath }),
    searchDiff: (baseTree, targetTree, query, caseSensitive) =>
      invoke('search_diff', { baseTree, targetTree, query, caseSensitive }),
    listApprovals: () => invoke('list_approvals'),
    setApproved: (commits, approved) => invoke('set_approved', { commits, approved }),
    listComments: (scopeKey) => invoke('list_comments', { scopeKey }),
    upsertComment: (c) => invoke('upsert_comment', { c }),
    deleteComment: (id) => invoke('delete_comment', { id }),
    deleteComments: (ids) => invoke('delete_comments', { ids }),
    clearComments: (scopeKey) => invoke('clear_comments', { scopeKey }),
    getSettings: () => invoke('get_settings'),
    setSettings: (s) => invoke('set_settings', { s }),
    readSettingsFile: () => invoke('read_settings_file'),
    checkSettings: (text) => invoke('check_settings', { text }),
    saveSettingsFile: (text) => invoke('save_settings_file', { text }),
    resetSettings: () => invoke('reset_settings'),
    reloadSettings: () => invoke('reload_settings'),
    openSettingsFile: () => invoke('open_settings_file'),
    writeClipboard: async (text) => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const { writeText } = await import('@tauri-apps/plugin-clipboard-manager');
        await writeText(text);
      }
    },
    startDictation: () => invoke('start_dictation'),
    stopDictation: () => invoke('stop_dictation'),
    onDictation: (cb) => listen<DictationEvent>('dictation', (e) => cb(e.payload)),
    onSnapshotCreated: (cb) => listen<Snapshot>('snapshot-created', (e) => cb(e.payload)),
    onWorktreeChanged: (cb) => listen<{ git_meta?: boolean } | null>('worktree-changed', (e) => cb({ git_meta: !!e.payload?.git_meta })),
  };
}

let apiPromise: Promise<Api> | null = null;

export function getApi(): Promise<Api> {
  if (!apiPromise) {
    apiPromise = isTauri ? tauriApi() : import('./mock').then((m) => m.mockApi);
  }
  return apiPromise;
}

/** Stable string form of a mode, used in comment scope keys and labels. */
export function modeKey(mode: DiffMode): string {
  switch (mode.kind) {
    case 'uncommitted':
    case 'staged':
      return mode.kind;
    case 'branch':
      return `branch:${mode.name}`;
    case 'range':
      return `range:${mode.from}-${mode.to}`;
    case 'since':
      return `since:${mode.n}`;
  }
}

export function modeLabel(mode: DiffMode): string {
  switch (mode.kind) {
    case 'uncommitted':
      return 'Uncommitted';
    case 'staged':
      return 'Staged';
    case 'branch':
      return `Branch · ${mode.name}`;
    case 'range':
      return `Snapshots #${mode.from} → #${mode.to}`;
    case 'since':
      return mode.n === 0 ? 'Since session start' : `Since snapshot #${mode.n}`;
  }
}
