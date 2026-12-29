import { useMemo } from 'react';
import { create } from 'zustand';
import { anchor, anchorText, isFileComment, isOverallComment, sideText } from '../lib/anchors';
import { exportReview, type ReviewItem } from '../lib/exportReview';
import { rowsFor } from '../lib/unified';
import { autoThreshold, groupSteps, rangesOverlap, stepApproval, type Step } from '../lib/steps';
import {
  getApi,
  modeKey,
  modeLabel,
  type Comment,
  type FileContentsResult,
  type Side,
  type DiffMode,
  type DiffSummary,
  type FileEntry,
  type RepoInfo,
  type Settings,
  type Snapshot,
} from '../api/tauri';
import { DEFAULT_SETTINGS, focusedGroup, pruneFilters, subgroupRules, visibleFiles } from '../lib/settings';
import { matchesLine, searchTerm } from '../lib/highlight';
import { buildTree, treeOrder } from '../lib/tree';

/** Filtered files, in the order the sidebar shows them. */
function filesInView(files: FileEntry[], filter: string, ext: string[], sub: string[], hits: Set<string> | null, settings: Settings): FileEntry[] {
  const rules = subgroupRules(focusedGroup(files, ext, settings.extension_groups), settings);
  const shown = visibleFiles(files, filter, ext, settings.extension_groups, { rules, selected: sub }).filter((f) => !hits || hits.has(f.path));
  return settings.file_view === 'tree' ? treeOrder(buildTree(shown)) : shown;
}

export type ContentsState = FileContentsResult | 'loading' | { error: string };

/** A new comment being written. start = end = 0 means the whole file. */
export interface Draft {
  path: string;
  side: Side;
  start: number;
  end: number;
}

export const isReady = (c: ContentsState | undefined): c is FileContentsResult =>
  !!c && c !== 'loading' && !('error' in c) && !c.skipped;

interface State {
  repo: RepoInfo | null;
  snapshots: Snapshot[];
  mode: DiffMode;
  summary: DiffSummary | null;
  /** modeKey of the mode `summary` was loaded for (it can lag `mode` while a live-follow refresh runs). */
  summaryKey: string | null;
  /** True only while the first summary for a mode is loading. */
  loading: boolean;
  error: string | null;
  /** Keyed by contentsKey(base, target, path). */
  contents: Record<string, ContentsState>;
  collapsed: Record<string, boolean>;
  activePath: string | null;
  filter: string;
  /** Selected extension chips (group names or ".ext"); empty = all files. */
  extFilter: string[];
  /** Selected subgroup chips of the one selected group; empty = the whole group. */
  subFilter: string[];
  /** Content search over the diff's changed lines. */
  search: string;
  /** Files whose changed lines match `search`; null = no search. */
  searchHits: Set<string> | null;
  /** Files searched so far while a search runs; null when done. */
  searchProgress: { done: number; total: number } | null;
  settings: Settings;
  settingsOpen: boolean;
  /** Bumped to ask DiffStream to scroll to activePath. */
  scrollRequest: { path: string; line?: number; side?: 'old' | 'new'; seq: number } | null;
  toast: { text: string; seq: number } | null;
  comments: Comment[];
  draft: Draft | null;
  editingId: string | null;
  reviewOpen: boolean;
  /** Approved capture commits. */
  approvals: Set<string>;
  /** User-chosen step gap; null = automatic. */
  groupGapMs: number | null;
  /** The gap actually in use (user's or automatic). */
  gapMs: number;
  /** Review steps, oldest first, derived from snapshots + gapMs. */
  steps: Step[];

  init(): Promise<void>;
  /** Apply settings from the backend (theme, step gap, …). */
  applySettings(s: Settings): void;
  /** Change some settings from the UI and save them. */
  updateSettings(patch: Partial<Settings>): Promise<void>;
  /** Re-read settings.json after an outside edit (window focus). */
  reloadSettings(): Promise<void>;
  openSettings(open: boolean): void;
  toggleExt(key: string, only?: boolean): void;
  clearExt(): void;
  toggleSub(key: string, only?: boolean): void;
  setSearch(query: string): void;
  /** Re-run the search over the current diff (after a refresh). */
  runSearch(): Promise<void>;
  clearSub(): void;
  collapseAll(): void;
  expandAll(): void;
  /** Branch for the Branch view: settings.base_branch if it exists here, else main/master. */
  defaultBranch(): string | null;
  /** Files of the current diff after the text and extension filters. */
  visibleFiles(): FileEntry[];
  openRepo(path?: string): Promise<void>;
  /** Re-read the open repo's current branch and branch list (after a checkout). */
  refreshRepo(): Promise<void>;
  loadSnapshots(): Promise<void>;
  /** A snapshot-created event: append it when it's the next one, else reload the list. */
  addSnapshot(snap: Snapshot): void;
  newSession(): Promise<void>;
  checkpoint(): Promise<void>;
  setMode(mode: DiffMode): Promise<void>;
  refresh(): Promise<void>;
  loadContents(path: string): Promise<void>;
  toggleCollapsed(path: string): void;
  setFilter(f: string): void;
  scrollTo(path: string, line?: number, side?: 'old' | 'new'): void;
  setActivePath(path: string | null): void;
  showToast(text: string): void;
  scopeKey(): string | null;
  loadComments(): Promise<void>;
  startDraft(d: Draft): void;
  cancelDraft(): void;
  saveDraft(body: string): Promise<void>;
  setEditing(id: string | null): void;
  updateComment(id: string, body: string): Promise<void>;
  deleteComment(id: string): Promise<void>;
  clearComments(): Promise<void>;
  toggleReview(open?: boolean): void;
  copyReview(): Promise<void>;
  /** Set the review's overall comment for this view ('' removes it). */
  saveOverall(body: string): Promise<void>;
  /** Contents for a path in the current diff, from cache or loaded on demand. */
  contentsFor(path: string): Promise<FileContentsResult | null>;
  loadApprovals(): Promise<void>;
  setApproved(step: Step, approved: boolean): Promise<void>;
  /** Change the step gap (null = automatic). Regroups immediately. */
  setGroupGap(ms: number | null): void;
  openStep(step: Step): Promise<void>;
  /** The step the current view shows, if it is one. */
  currentStep(): Step | null;
  /** "Step 3", "Uncommitted", … */
  viewLabel(): string;
}

/** A comment in the current view's scope (null when no repo is open). */
function newComment(
  get: () => State,
  fields: Pick<Comment, 'path' | 'side' | 'start_line' | 'end_line' | 'anchor_text' | 'body'>,
): Comment | null {
  const scope = get().scopeKey();
  if (!scope) return null;
  const now = Date.now();
  const mode = get().mode;
  const commitOf = (n: number) => get().snapshots.find((s) => s.n === n)?.commit ?? null;
  return {
    id: crypto.randomUUID(),
    scope_key: scope,
    ...fields,
    created_at: now,
    updated_at: now,
    // Step comments remember their snapshot range so they follow regrouping.
    base_commit: mode.kind === 'range' ? commitOf(mode.from) : null,
    target_commit: mode.kind === 'range' ? commitOf(mode.to) : null,
  };
}

/** Steps for a snapshot list and gap setting. */
function derive(snapshots: Snapshot[], groupGapMs: number | null) {
  const gapMs = groupGapMs ?? autoThreshold(snapshots);
  return { gapMs, steps: groupSteps(snapshots, gapMs) };
}

/** Click selects only `key` (again: clears); ⌘-click adds or removes it. */
const toggled = (cur: string[], key: string, only?: boolean) =>
  only ? (cur.length === 1 && cur[0] === key ? [] : [key]) : cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key];

const stepMode = (st: Step): DiffMode => ({ kind: 'range', from: st.fromN, to: st.toN });

// path -> entry, built once per summary (no linear `files.find` per lookup).
const fileIndexes = new WeakMap<object, Map<string, FileEntry>>();
export function fileIndex(s: Pick<DiffSummary, 'files'>): Map<string, FileEntry> {
  let idx = fileIndexes.get(s);
  if (!idx) {
    idx = new Map(s.files.map((f) => [f.path, f]));
    fileIndexes.set(s, idx);
  }
  return idx;
}

/**
 * Cache key of a file's contents. Keyed by the two blob ids when the backend
 * sends them, so a live refresh after editing one file keeps every other
 * file's contents (and their highlighting); otherwise by the tree pair.
 */
export function contentsKey(s: Pick<DiffSummary, 'base_tree' | 'target_tree' | 'files'>, path: string): string {
  const f = s.files ? fileIndex(s).get(path) : undefined;
  return f?.old_oid && f.new_oid ? `${f.old_oid}:${f.new_oid}:${f.old_path ?? ''}:${path}` : `${s.base_tree}:${s.target_tree}:${path}`;
}

// Loaded contents are published in batches (one store update per ~frame)
// instead of copying the whole cache once per file.
let pendingContents: Record<string, ContentsState> | null = null;
let flushWaiters: (() => void)[] = [];

let refreshSeq = 0;
/** modeKey of the refresh in flight, if any. */
let refreshInFlight: string | null = null;
let refreshPending = false;
let snapshotsSeq = 0;
let searchSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let listening = false;
let initPromise: Promise<void> | null = null;
const inFlightContents = new Map<string, Promise<void>>();
let scrollSeq = 0;
let remapTimer: ReturnType<typeof setTimeout> | undefined;
let persistTimer: ReturnType<typeof setTimeout> | undefined;

let applySnapshots: (snapshots: Snapshot[]) => void = () => {};

export const useStore = create<State>((set, get) => {
  applySnapshots = (snapshots) => {
    const before = get().currentStep();
    const wasLatest = !!before && before.index === get().steps.length;
    const prevBaseline = get().snapshots[0]?.commit;
    set({ snapshots, ...derive(snapshots, get().groupGapMs) });
    const mode = get().mode;
    const exists = (n: number) => snapshots.some((s) => s.n === n);
    // The open view may no longer exist, or belong to an older session (a new
    // session restarts numbering, so #0 exists again but is another snapshot).
    const newSession = !!prevBaseline && snapshots[0]?.commit !== prevBaseline;
    const sessionView = mode.kind === 'since' || mode.kind === 'range';
    if ((sessionView && newSession) || (mode.kind === 'since' && !exists(mode.n)) || (mode.kind === 'range' && !(exists(mode.from) && exists(mode.to)))) {
      void get().setMode({ kind: 'uncommitted' });
      return;
    }
    // Following the latest step: keep showing the step that holds what was
    // shown last, even when automatic regrouping split or merged steps.
    if (wasLatest && mode.kind === 'range') {
      const st = get().steps.find((x) => x.fromN < mode.to && mode.to <= x.toN) ?? get().steps.find((x) => x.fromN === mode.from);
      if (st && (st.fromN !== mode.from || st.toN !== mode.to)) void get().setMode(stepMode(st));
    }
  };

  return {
  repo: null,
  snapshots: [],
  mode: { kind: 'uncommitted' },
  summary: null,
  summaryKey: null,
  loading: false,
  error: null,
  contents: {},
  collapsed: {},
  activePath: null,
  filter: '',
  extFilter: [],
  subFilter: [],
  search: '',
  searchHits: null,
  searchProgress: null,
  settings: DEFAULT_SETTINGS,
  settingsOpen: false,
  scrollRequest: null,
  toast: null,
  comments: [],
  draft: null,
  editingId: null,
  reviewOpen: false,
  approvals: new Set(),
  groupGapMs: null,
  gapMs: 5 * 60_000,
  steps: [],

  init() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const api = await getApi();
      if (!listening) {
        listening = true;
        await api.onSnapshotCreated((snap) => get().addSnapshot(snap));
        await api.onWorktreeChanged((ev) => {
          if (ev.git_meta) void get().refreshRepo();
          // A step compares two fixed snapshots, so it never needs a refresh.
          if (get().mode.kind !== 'range') void get().refresh();
        });
      }
      const [repo, settings] = await Promise.all([api.currentRepo(), api.getSettings()]);
      get().applySettings(settings);
      set({ repo });
      if (repo) await Promise.all([get().refresh(), get().loadSnapshots(), get().loadComments(), get().loadApprovals()]);
    })();
    return initPromise;
  },

  async loadSnapshots() {
    const seq = ++snapshotsSeq;
    const root = get().repo?.root;
    const api = await getApi();
    const snapshots = await api.listSnapshots();
    // An older request answering last must not restore an older list (or another repo's).
    if (seq !== snapshotsSeq || get().repo?.root !== root) return;
    applySnapshots(snapshots);
  },

  addSnapshot(snap) {
    const cur = get().snapshots;
    const last = cur[cur.length - 1];
    if (snap && last && snap.repo_path === last.repo_path && snap.n === last.n + 1) {
      snapshotsSeq++; // supersedes any list request in flight
      applySnapshots([...cur, snap]);
    } else {
      void get().loadSnapshots();
    }
  },

  async newSession() {
    const api = await getApi();
    await api.newSession();
    await get().loadSnapshots();
    get().showToast('New session started');
  },

  async checkpoint() {
    const api = await getApi();
    const snap = await api.takeSnapshot();
    if (!snap) get().showToast('No changes since the last snapshot');
    await get().loadSnapshots();
  },

  async openRepo(path) {
    const api = await getApi();
    const target = path ?? (await api.pickRepo());
    if (!target) return;
    try {
      const repo = await api.openRepo(target);
      snapshotsSeq++;
      set({
        repo,
        mode: { kind: 'uncommitted' },
        summary: null,
        summaryKey: null,
        contents: {},
        collapsed: {},
        activePath: null,
        error: null,
        snapshots: [],
        steps: [],
        approvals: new Set(),
        comments: [],
        draft: null,
        editingId: null,
        searchHits: null,
      });
      await Promise.all([get().refresh(), get().loadSnapshots(), get().loadComments(), get().loadApprovals()]);
    } catch (e) {
      set({ error: String(e) });
    }
  },

  async refreshRepo() {
    if (!get().repo) return;
    const api = await getApi();
    const repo = await api.currentRepo();
    if (!repo || repo.root !== get().repo?.root) return;
    const prev = get().repo!;
    if (repo.branch === prev.branch && repo.branches.join('\n') === prev.branches.join('\n')) return;
    set({ repo });
    if (repo.branch !== prev.branch) {
      get().showToast(`Switched to ${repo.branch}`);
      if (get().mode.kind !== 'range') void get().refresh();
    }
  },

  async setMode(mode) {
    const prev = get().mode;
    if (modeKey(mode) === modeKey(prev) && get().summary) return;
    // Growing the same step (live follow) keeps scroll, collapse state and drafts.
    const sameStep = mode.kind === 'range' && prev.kind === 'range' && mode.from === prev.from;
    set(sameStep ? { mode } : { mode, summary: null, summaryKey: null, loading: true, collapsed: {}, activePath: null, draft: null, editingId: null });
    await Promise.all([get().refresh(), get().loadComments()]);
  },

  async refresh() {
    if (!get().repo) return;
    const mode = get().mode;
    const key = modeKey(mode);
    // Coalesce overlapping refreshes for the same mode (also while the first
    // summary loads) so rapid file bursts don't pile up behind git's
    // working-tree capture lock. A different mode starts its own request.
    if (refreshInFlight === key) {
      refreshPending = true;
      return;
    }
    const seq = ++refreshSeq;
    refreshInFlight = key;
    refreshPending = false;
    if (!get().summary) set({ loading: true });
    try {
      const api = await getApi();
      const summary = await api.getDiff(mode);
      // Ignore stale responses (mode switched, or a newer refresh started).
      if (seq !== refreshSeq) return;
      // Keep cached contents only for files (blob pairs) still in this diff.
      const keep = new Set(summary.files.map((f) => contentsKey(summary, f.path)));
      const contents = Object.fromEntries(Object.entries(get().contents).filter(([k]) => keep.has(k)));
      const { extFilter, subFilter, settings } = get();
      set({ summary, summaryKey: key, contents, loading: false, error: null, ...pruneFilters(summary.files, extFilter, subFilter, settings) });
      if (get().search.trim()) void get().runSearch();
    } catch (e) {
      if (seq !== refreshSeq) return;
      set({ loading: false, error: String(e) });
    } finally {
      if (seq === refreshSeq) {
        refreshInFlight = null;
        if (refreshPending) {
          refreshPending = false;
          void get().refresh();
        }
      }
    }
  },

  loadContents(path) {
    const summary = get().summary;
    if (!summary) return Promise.resolve();
    const key = contentsKey(summary, path);
    if (get().contents[key]) return Promise.resolve();
    const pending = inFlightContents.get(key);
    if (pending) return pending;
    const file = fileIndex(summary).get(path);
    if (!file) return Promise.resolve();
    // Still wanted: the current diff has the same blobs for this path.
    const stillWanted = () => {
      const cur = get().summary;
      return !!cur && contentsKey(cur, path) === key;
    };
    const publish = (value: ContentsState): Promise<void> => {
      (pendingContents ??= {})[key] = value;
      if (flushWaiters.length === 0) {
        setTimeout(() => {
          const batch = pendingContents;
          const waiters = flushWaiters;
          pendingContents = null;
          flushWaiters = [];
          if (batch) set((s) => ({ contents: { ...s.contents, ...batch } }));
          for (const w of waiters) w();
        }, 16);
      }
      return new Promise<void>((resolve) => flushWaiters.push(resolve));
    };
    const req = (async () => {
      try {
        const api = await getApi();
        const result = file.is_binary
          ? { old: null, new: null, skipped: 'binary' }
          : await api.getFileContents(summary.base_tree, summary.target_tree, file.path, file.old_path);
        if (stillWanted()) await publish(result);
      } catch (e) {
        if (stillWanted()) await publish({ error: String(e) });
      } finally {
        inFlightContents.delete(key);
      }
    })();
    inFlightContents.set(key, req);
    return req;
  },

  toggleCollapsed(path) {
    set((s) => ({ collapsed: { ...s.collapsed, [path]: !s.collapsed[path] } }));
  },

  setFilter(filter) {
    set({ filter });
  },

  applySettings(settings) {
    document.documentElement.dataset.theme = settings.theme;
    localStorage.setItem('easydiff.theme', settings.theme); // first paint on next launch
    const groupGapMs = settings.step_split_gap_seconds == null ? null : settings.step_split_gap_seconds * 1000;
    const groups = Object.keys(settings.extension_groups);
    set({
      settings,
      groupGapMs,
      ...derive(get().snapshots, groupGapMs),
      // Drop selections of groups that no longer exist.
      extFilter: get().extFilter.filter((k) => k.startsWith('.') || k.startsWith('(') || groups.includes(k)),
    });
  },

  async updateSettings(patch) {
    const next = { ...get().settings, ...patch };
    get().applySettings(next);
    try {
      await (await getApi()).setSettings(next);
    } catch (e) {
      get().showToast(`Couldn't save settings: ${String(e)}`);
    }
  },

  async reloadSettings() {
    try {
      const s = await (await getApi()).reloadSettings();
      if (JSON.stringify(s) !== JSON.stringify(get().settings)) {
        get().applySettings(s);
        get().showToast('Settings reloaded');
      }
    } catch (e) {
      get().showToast(`settings.json has an error, keeping the previous settings: ${String(e)}`);
    }
  },

  openSettings(settingsOpen) {
    set({ settingsOpen });
  },

  toggleExt(key, only) {
    const cur = get().extFilter;
    set({ extFilter: toggled(cur, key, only), subFilter: [] });
  },

  clearExt() {
    set({ extFilter: [], subFilter: [] });
  },

  toggleSub(key, only) {
    set({ subFilter: toggled(get().subFilter, key, only) });
  },

  clearSub() {
    set({ subFilter: [] });
  },

  setSearch(search) {
    set({ search });
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void get().runSearch(), search.trim() ? 200 : 0);
  },

  async runSearch() {
    const seq = ++searchSeq;
    const term = searchTerm(get().search);
    const summary = get().summary;
    if (!term || !summary) {
      set({ searchHits: null, searchProgress: null });
      return;
    }
    const api = await getApi();
    if (api.searchDiff) {
      set({ searchProgress: { done: 0, total: summary.files.length } });
      try {
        const matched = await api.searchDiff(summary.base_tree, summary.target_tree, term.text, term.caseSensitive);
        if (seq !== searchSeq) return;
        set({ searchHits: new Set(matched), searchProgress: null });
        return;
      } catch {
        // Fall back to client-side scan if backend search fails.
        if (seq !== searchSeq) return;
      }
    }
    const queue = summary.files.filter((f) => !f.is_binary);
    const total = queue.length;
    const hits = new Set<string>();
    let done = 0;
    set({ searchHits: new Set(), searchProgress: { done, total } });
    const worker = async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        // Through the shared cache, so files found here render without loading again.
        await get().loadContents(f.path);
        const cached = get().contents[contentsKey(summary, f.path)];
        const contents = isReady(cached) ? cached : null;
        if (seq !== searchSeq) return;
        done++;
        if (contents && rowsFor(contents, f.path).some((r) => r.type !== 'context' && matchesLine(r.text, term))) hits.add(f.path);
        // Publish in batches so the file list fills in without re-rendering per file.
        if (done === total || done % 20 === 0) set({ searchHits: new Set(hits), searchProgress: done === total ? null : { done, total } });
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  },

  collapseAll() {
    set({ collapsed: Object.fromEntries(get().visibleFiles().map((f) => [f.path, true])) });
  },

  expandAll() {
    set({ collapsed: {} });
  },

  defaultBranch() {
    const { repo, settings } = get();
    if (!repo) return null;
    if (repo.branches.includes(settings.base_branch)) return settings.base_branch;
    return repo.default_base ?? repo.branches[0] ?? null;
  },

  visibleFiles() {
    const { summary, filter, extFilter, subFilter, searchHits, settings } = get();
    return filesInView(summary?.files ?? [], filter, extFilter, subFilter, searchHits, settings);
  },

  scrollTo(path, line, side) {
    set({ activePath: path, scrollRequest: { path, line, side, seq: ++scrollSeq } });
  },

  setActivePath(activePath) {
    if (get().activePath !== activePath) set({ activePath });
  },

  scopeKey() {
    const repo = get().repo;
    if (!repo) return null;
    // Step comments share one scope and are filtered by snapshot range, so
    // they follow the code when steps regroup.
    const mode = get().mode;
    if (mode.kind === 'range') return `${repo.root}::steps`;
    // "Since #n" by the snapshot's commit: numbering restarts with each session,
    // and a new session's #0 must not show the previous session's comments.
    if (mode.kind === 'since') {
      const commit = get().snapshots.find((s) => s.n === mode.n)?.commit;
      if (commit) return `${repo.root}::since@${commit}`;
    }
    return `${repo.root}::${modeKey(mode)}`;
  },

  async loadComments() {
    const scope = get().scopeKey();
    if (!scope) return set({ comments: [] });
    const mode = get().mode;
    let comments = await (await getApi()).listComments(scope);
    if (get().scopeKey() !== scope || modeKey(get().mode) !== modeKey(mode)) return;
    if (mode.kind === 'range') {
      const nOf = new Map(get().snapshots.map((s) => [s.commit, s.n]));
      comments = comments.filter((c) => {
        const a = c.base_commit ? nOf.get(c.base_commit) : undefined;
        const b = c.target_commit ? nOf.get(c.target_commit) : undefined;
        return a !== undefined && b !== undefined && rangesOverlap(a, b, mode.from, mode.to);
      });
    }
    set({ comments });
  },

  startDraft(draft) {
    set({ draft, editingId: null });
  },

  cancelDraft() {
    set({ draft: null });
  },

  async saveDraft(body) {
    const { draft, summary } = get();
    if (!draft || !summary || !body.trim()) return;
    const wholeFile = draft.start === 0;
    // Freeze the scope and snapshot range before awaiting: the view may change meanwhile.
    const base = newComment(get, { path: draft.path, side: draft.side, start_line: draft.start, end_line: draft.end, anchor_text: '', body: body.trim() });
    if (!base) return;
    const contents = wholeFile ? null : await get().contentsFor(draft.path);
    const comment = { ...base, anchor_text: contents ? anchorText(sideText(contents, draft.side), draft.start, draft.end) : '' };
    const visible = () => get().scopeKey() === comment.scope_key;
    if (visible()) set((s) => ({ comments: [...s.comments, comment], draft: s.draft === draft ? null : s.draft }));
    try {
      await (await getApi()).upsertComment(comment);
    } catch (e) {
      if (visible()) set((s) => ({ comments: s.comments.filter((c) => c.id !== comment.id), draft: s.draft ?? draft }));
      get().showToast(`Couldn't save the comment: ${String(e)}`);
    }
  },

  async saveOverall(body) {
    const existing = get().comments.find(isOverallComment);
    const text = body.trim();
    if (!text) {
      if (existing) await get().deleteComment(existing.id);
      return;
    }
    if (existing?.body === text) return;
    const comment = existing
      ? { ...existing, body: text, updated_at: Date.now() }
      : newComment(get, { path: '', side: 'new', start_line: 0, end_line: 0, anchor_text: '', body: text });
    if (!comment) return;
    set((s) => ({ comments: existing ? s.comments.map((c) => (c.id === comment.id ? comment : c)) : [...s.comments, comment] }));
    await (await getApi()).upsertComment(comment);
  },

  setEditing(editingId) {
    set({ editingId, draft: null });
  },

  async updateComment(id, body) {
    const c = get().comments.find((x) => x.id === id);
    if (!c || !body.trim()) return;
    const updated = { ...c, body: body.trim(), updated_at: Date.now() };
    set((s) => ({ comments: s.comments.map((x) => (x.id === id ? updated : x)), editingId: null }));
    try {
      await (await getApi()).upsertComment(updated);
    } catch (e) {
      set((s) => ({ comments: s.comments.map((x) => (x.id === id && x === updated ? c : x)) }));
      get().showToast(`Couldn't save the comment: ${String(e)}`);
    }
  },

  async deleteComment(id) {
    set((s) => ({ comments: s.comments.filter((x) => x.id !== id), editingId: s.editingId === id ? null : s.editingId }));
    await (await getApi()).deleteComment(id);
  },

  async clearComments() {
    const scope = get().scopeKey();
    if (!scope) return;
    const shown = get().comments;
    set({ comments: [], editingId: null });
    const api = await getApi();
    try {
      // Step comments share one scope across all steps: delete only the ones this step shows.
      if (get().mode.kind === 'range' && api.deleteComments) await api.deleteComments(shown.map((c) => c.id));
      else if (get().mode.kind !== 'range') await api.clearComments(scope);
      else for (const c of shown) await api.deleteComment(c.id);
    } catch (e) {
      if (get().scopeKey() === scope) set({ comments: shown });
      get().showToast(`Couldn't clear comments: ${String(e)}`);
    }
  },

  toggleReview(open) {
    set((s) => ({ reviewOpen: open ?? !s.reviewOpen }));
  },

  async contentsFor(path) {
    const summary = get().summary;
    if (!summary) return null;
    await get().loadContents(path);
    const cached = get().contents[contentsKey(summary, path)];
    return isReady(cached) ? cached : null;
  },

  async copyReview() {
    // Freeze what is being exported before awaiting anything.
    const { summary, repo } = get();
    const modeLabelNow = get().viewLabel();
    // Merged steps can hold several overall comments (one per original step): keep them all.
    const overall = get()
      .comments.filter(isOverallComment)
      .map((c) => c.body.trim())
      .filter(Boolean)
      .join('\n\n');
    const comments = get().comments.filter((c) => !isOverallComment(c));
    if (!comments.length && !overall) return get().showToast('No comments to copy');
    const inDiff = summary ? fileIndex(summary) : new Map<string, FileEntry>();
    const items: ReviewItem[] = await Promise.all(
      comments.map(async (comment) => {
        if (isFileComment(comment)) return { comment, start: 0, end: 0, outdated: false, rows: null };
        // A file that left the diff can't be verified: don't present the stored snippet as current code.
        if (!inDiff.has(comment.path)) return { comment, start: comment.start_line, end: comment.end_line, outdated: true, rows: null };
        const contents = get().summary === summary ? await get().contentsFor(comment.path) : null;
        if (!contents) return { comment, start: comment.start_line, end: comment.end_line, outdated: true, rows: null };
        const a = anchor(comment, sideText(contents, comment.side));
        return { comment, start: a.start, end: a.end, outdated: a.outdated, rows: rowsFor(contents, comment.path) };
      }),
    );
    const markdown = exportReview({
      modeLabel: modeLabelNow,
      repoName: repo?.name ?? 'repo',
      fileOrder: summary?.files.map((f) => f.path) ?? [],
      items,
      overall,
    });
    try {
      await (await getApi()).writeClipboard(markdown);
      const n = comments.length;
      get().showToast(`Review copied (${overall ? 'overall comment + ' : ''}${n} comment${n === 1 ? '' : 's'})`);
    } catch (e) {
      get().showToast(`Couldn't copy: ${String(e)}`);
    }
  },

  async loadApprovals() {
    const list = await (await getApi()).listApprovals();
    set({ approvals: new Set(list) });
  },

  async setApproved(step, approved) {
    // While a live-follow refresh runs, the step already includes captures
    // whose diff isn't on screen yet: don't approve what wasn't shown.
    const { summaryKey, mode } = get();
    if (approved && mode.kind === 'range' && summaryKey !== modeKey(stepMode(step))) {
      get().showToast('The step just grew: wait for its new changes to load, then approve');
      return;
    }
    const commits = step.captures.map((c) => c.commit);
    const previous = get().approvals;
    set((s) => {
      const next = new Set(s.approvals);
      for (const c of commits) approved ? next.add(c) : next.delete(c);
      return { approvals: next };
    });
    try {
      await (await getApi()).setApproved(commits, approved);
    } catch (e) {
      set({ approvals: previous });
      get().showToast(`Couldn't save the approval: ${String(e)}`);
      return;
    }
    if (!approved) return;
    // Move on to the next step that still needs review: newer first, then older.
    const { steps, approvals } = get();
    const pending = (st: Step) => stepApproval(st, approvals) !== 'approved';
    const next = steps.slice(step.index).find(pending) ?? steps.slice(0, step.index - 1).reverse().find(pending);
    if (next) {
      get().showToast(`Step ${step.index} approved · opening step ${next.index}`);
      await get().openStep(next);
    } else {
      get().showToast(`Step ${step.index} approved · all steps reviewed`);
    }
  },

  setGroupGap(ms) {
    const settings = { ...get().settings, step_split_gap_seconds: ms == null ? null : Math.round(ms / 1000) };
    set({ settings, groupGapMs: ms, ...derive(get().snapshots, ms) });
    // Persist and re-point the open step once the slider settles.
    clearTimeout(persistTimer);
    persistTimer = setTimeout(async () => {
      const api = await getApi();
      await api.setSettings(get().settings).catch((e) => get().showToast(`Couldn't save settings: ${String(e)}`));
    }, 400);
    clearTimeout(remapTimer);
    remapTimer = setTimeout(() => {
      const mode = get().mode;
      if (mode.kind !== 'range' || get().currentStep()) return;
      // Open the regrouped step that contains the end of what was open.
      const st = get().steps.find((x) => x.fromN < mode.to && mode.to <= x.toN);
      if (st) void get().openStep(st);
    }, 250);
  },

  async openStep(step) {
    await get().setMode(stepMode(step));
  },

  currentStep() {
    const mode = get().mode;
    if (mode.kind !== 'range') return null;
    return get().steps.find((st) => st.fromN === mode.from && st.toN === mode.to) ?? null;
  },

  viewLabel() {
    const st = get().currentStep();
    if (st) return `Step ${st.index}`;
    const mode = get().mode;
    if (mode.kind === 'since') {
      const after = get().steps.find((x) => x.fromN === mode.n);
      if (mode.n === 0) return 'Since session start';
      return after ? `Since step ${after.index}` : modeLabel(mode);
    }
    return modeLabel(mode);
  },

  showToast(text) {
    const seq = ++scrollSeq;
    set({ toast: { text, seq } });
    setTimeout(() => {
      if (get().toast?.seq === seq) set({ toast: null });
    }, 2200);
  },
  };
});

/** The current diff's files after the text and extension filters (stable between renders). */
export function useVisibleFiles(): FileEntry[] {
  const summary = useStore((s) => s.summary);
  const filter = useStore((s) => s.filter);
  const extFilter = useStore((s) => s.extFilter);
  const subFilter = useStore((s) => s.subFilter);
  const searchHits = useStore((s) => s.searchHits);
  const settings = useStore((s) => s.settings);
  return useMemo(
    () => filesInView(summary?.files ?? [], filter, extFilter, subFilter, searchHits, settings),
    [summary, filter, extFilter, subFilter, searchHits, settings],
  );
}
