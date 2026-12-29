// The browser preview uses sample data instead of opening real repositories.
// Comments persist in localStorage so a reload behaves like an app restart.

import type { Api, Comment, DiffMode, DiffSummary, FileEntry, Settings, Snapshot } from './tauri';
import { DEFAULT_SETTINGS, parseSettings } from '../lib/settings';

interface MockFile {
  path: string;
  old_path?: string;
  old: string | null;
  new: string | null;
}

const phpOld = `<?php

function summarizeNotes(array $notes): string
{
    return implode(", ", $notes);
}
`;

const phpNew = `<?php

function summarizeNotes(array $notes): string
{
    $labels = array_map('trim', $notes);
    $labels = array_filter($labels, fn ($label) => $label !== '');
    return implode(", ", $labels);
}
`;

const tsOld = `import { useEffect, useState } from 'react';

export function useDebounce<T>(value: T, delay = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}
`;

const tsNew = `import { useEffect, useRef, useState } from 'react';

/** Returns \`value\` after it has stopped changing for \`delay\` ms. */
export function useDebounce<T>(value: T, delay = 250): T {
  const [debounced, setDebounced] = useState(value);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}
`;

const rustNew = `use anyhow::Result;

/// Parses a numstat line like "12\\t3\\tpath".
pub fn parse_numstat(line: &str) -> Result<(u32, u32, String)> {
    let mut parts = line.splitn(3, '\\t');
    let add = parts.next().unwrap_or("0").parse().unwrap_or(0);
    let del = parts.next().unwrap_or("0").parse().unwrap_or(0);
    let path = parts.next().unwrap_or_default().to_string();
    Ok((add, del, path))
}
`;

const longOld = Array.from({ length: 120 }, (_, i) => `const value${i} = compute(${i}); // line ${i + 1}`).join('\n') + '\n';
const longNew = longOld
  .split('\n')
  .map((l, i) => (i === 40 ? 'const value40 = computeFast(40); // tuned' : i === 95 ? `${l}\nconst extra = value95 * 2;` : l))
  .join('\n');

const FILES: MockFile[] = [
  { path: 'examples/notes/summarize.php', old: phpOld, new: phpNew },
  { path: 'src/hooks/useDebounce.ts', old: tsOld, new: tsNew },
  { path: 'src-tauri/src/numstat.rs', old: null, new: rustNew },
  { path: 'src/legacy/oldHelper.js', old: 'export const legacy = () => {\n  return 42;\n};\n', new: null },
  { path: 'src/lib/generated/values.ts', old: longOld, new: longNew },
];

function countLines(a: string | null, b: string | null): { additions: number; deletions: number } {
  const al = a ? a.split('\n') : [];
  const bl = b ? b.split('\n') : [];
  const aSet = new Map<string, number>();
  for (const l of al) aSet.set(l, (aSet.get(l) ?? 0) + 1);
  let additions = 0;
  for (const l of bl) {
    const c = aSet.get(l) ?? 0;
    if (c > 0) aSet.set(l, c - 1);
    else additions++;
  }
  let deletions = 0;
  for (const c of aSet.values()) deletions += c;
  return { additions, deletions };
}

function entry(f: MockFile): FileEntry {
  const { additions, deletions } = countLines(f.old, f.new);
  return {
    path: f.path,
    old_path: f.old_path ?? null,
    status: f.old === null ? 'added' : f.new === null ? 'deleted' : 'modified',
    additions,
    deletions,
    is_binary: false,
  };
}

// Three agent bursts (captures a few seconds apart) separated by review
// pauses of 18 and 9 minutes, with a checkpoint closing the second burst.
function mockSnapshots(): Snapshot[] {
  const repo_path = '/workspace/sample-notes';
  const plan: Array<[gapMs: number, source?: Snapshot['source'], label?: string]> = [
    [6_000], [4_000], [9_000], [3_000], [5_000], [7_000],
    [18 * 60_000], [4_000], [6_000], [3_000], [8_000, 'checkpoint', 'Manual checkpoint'],
    [9 * 60_000], [5_000], [4_000], [6_000],
  ];
  let t = Date.now() - 50 * 60_000;
  const out: Snapshot[] = [
    { repo_path, n: 0, tree: 't0', commit: 'c0', created_at: t, changed_at: t, source: 'baseline', label: null, files_changed: 0, additions: 0, deletions: 0 },
  ];
  plan.forEach(([gap, source = 'capture', label = null], i) => {
    const changed = t + gap;
    t = changed + 1500;
    out.push({ repo_path, n: i + 1, tree: `t${i + 1}`, commit: `c${i + 1}`, created_at: t, changed_at: changed, source, label, files_changed: 1 + (i % 3), additions: 3 + ((i * 7) % 11), deletions: (i * 3) % 4 });
  });
  return out;
}
let snapshots: Snapshot[] = mockSnapshots();

function filesFor(mode: DiffMode): MockFile[] {
  switch (mode.kind) {
    case 'uncommitted':
    case 'branch':
      return FILES;
    case 'staged':
      return FILES.slice(0, 2);
    case 'range': {
      // Deterministic, roughly proportional to the range size.
      const size = Math.max(1, Math.min(FILES.length, Math.ceil((mode.to - mode.from) / 2)));
      const start = mode.from % FILES.length;
      return Array.from({ length: size }, (_, i) => FILES[(start + i) % FILES.length]);
    }
    case 'since':
      return FILES.slice(Math.min(FILES.length - 1, Math.floor(mode.n / 4)));
  }
}

const APPROVALS_KEY = 'easydiff.mock.approvals';
const SETTINGS_KEY = 'easydiff.mock.settings';

const COMMENTS_KEY = 'easydiff.mock.comments';
const loadComments = (): Comment[] => JSON.parse(localStorage.getItem(COMMENTS_KEY) ?? '[]');
const saveComments = (c: Comment[]) => localStorage.setItem(COMMENTS_KEY, JSON.stringify(c));

const pretty = (s: Settings) => JSON.stringify(s, null, 2) + '\n';
let settingsText: string = localStorage.getItem(SETTINGS_KEY) ?? pretty(DEFAULT_SETTINGS);
let settings: Settings = (() => {
  try {
    return parseSettings(settingsText);
  } catch {
    return DEFAULT_SETTINGS;
  }
})();
const saveText = (text: string) => {
  settings = parseSettings(text);
  settingsText = text;
  localStorage.setItem(SETTINGS_KEY, text);
  return settings;
};
const repo = { root: '/workspace/sample-notes', name: 'sample-notes', branch: 'feature/note-summary', branches: ['master', 'main', 'feature/note-summary', 'fix/debounce'], default_base: 'main' };

const delay = <T,>(v: T, ms = 30) => new Promise<T>((r) => setTimeout(() => r(v), ms));

export const mockApi: Api = {
  openRepo: () => delay(repo),
  currentRepo: () => delay(repo),
  pickRepo: () => delay('/workspace/sample-notes'),
  listSnapshots: () => delay(snapshots),
  takeSnapshot: async (label) => {
    const last = snapshots[snapshots.length - 1];
    const now = Date.now();
    const s: Snapshot = { ...last, n: last.n + 1, tree: `t${last.n + 1}`, commit: `c${last.n + 1}`, created_at: now, changed_at: now, source: 'manual', label: label ?? null };
    snapshots = [...snapshots, s];
    return delay(s);
  },
  newSession: async () => {
    const now = Date.now();
    snapshots = [{ ...snapshots[0], created_at: now, changed_at: now }];
    return delay(snapshots[0]);
  },
  getDiff: async (mode) => {
    const files = filesFor(mode).map(entry).sort((a, b) => a.path.localeCompare(b.path));
    const key = JSON.stringify(mode);
    const summary: DiffSummary = {
      base_tree: `base:${key}`,
      target_tree: `target:${key}`,
      base_label: 'HEAD',
      target_label: 'working tree',
      files,
      total_additions: files.reduce((s, f) => s + f.additions, 0),
      total_deletions: files.reduce((s, f) => s + f.deletions, 0),
    };
    return delay(summary);
  },
  getFileContents: async (_b, _t, path) => {
    const f = FILES.find((x) => x.path === path);
    return delay({ old: f?.old ?? null, new: f?.new ?? null, skipped: null }, 60);
  },
  listApprovals: async () => delay(JSON.parse(localStorage.getItem(APPROVALS_KEY) ?? '[]') as string[]),
  setApproved: async (commits, approved) => {
    const set = new Set<string>(JSON.parse(localStorage.getItem(APPROVALS_KEY) ?? '[]'));
    for (const c of commits) approved ? set.add(c) : set.delete(c);
    localStorage.setItem(APPROVALS_KEY, JSON.stringify([...set]));
    return delay(undefined, 5);
  },
  listComments: async (scopeKey) => delay(loadComments().filter((c) => c.scope_key === scopeKey)),
  upsertComment: async (c) => {
    const all = loadComments().filter((x) => x.id !== c.id);
    saveComments([...all, c]);
    return delay(c, 5);
  },
  deleteComment: async (id) => {
    saveComments(loadComments().filter((x) => x.id !== id));
    return delay(undefined, 5);
  },
  clearComments: async (scopeKey) => {
    saveComments(loadComments().filter((x) => x.scope_key !== scopeKey));
    return delay(undefined, 5);
  },
  getSettings: () => delay(settings),
  setSettings: async (s) => {
    saveText(pretty(s));
  },
  readSettingsFile: async () => delay({ path: '~/Library/Application Support/dev.easydiff.app/settings.json', text: settingsText }),
  checkSettings: async (text) => parseSettings(text),
  saveSettingsFile: async (text) => saveText(text),
  resetSettings: async () => {
    saveText(pretty(DEFAULT_SETTINGS));
    return { path: '~/Library/Application Support/dev.easydiff.app/settings.json', text: settingsText };
  },
  reloadSettings: async () => settings,
  openSettingsFile: async () => {},
  writeClipboard: (text) => navigator.clipboard.writeText(text),
  // Browsers have no OS speech hook; MicButton falls back to Web Speech.
  startDictation: async () => {
    throw new Error('Voice input needs the EasyDiff app');
  },
  stopDictation: async () => {},
  onDictation: async () => () => {},
  onSnapshotCreated: async () => () => {},
  onWorktreeChanged: async () => () => {},
};
