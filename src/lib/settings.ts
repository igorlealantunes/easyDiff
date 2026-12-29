// Settings defaults and extension-filter helpers. The backend validates
// settings.json (src-tauri/src/settings.rs); parseSettings mirrors it for the
// browser mock and tests.

import type { FileEntry, Settings } from '../api/tauri';
import languagesJson from './languages.json';

const languages = languagesJson as Pick<Settings, 'extension_groups' | 'subgroups'>;

export const DEFAULT_SETTINGS: Settings = {
  theme: 'dark',
  show_full_path: false,
  file_view: 'list',
  base_branch: 'master',
  step_split_gap_seconds: null,
  // Shared with the backend's Settings::default (src-tauri/src/settings.rs).
  extension_groups: languages.extension_groups,
  subgroups: languages.subgroups,
};

const KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[];

export function parseSettings(text: string): Settings {
  const v: unknown = JSON.parse(text);
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('settings must be a JSON object: { "key": value, … }');
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KEYS.includes(k as keyof Settings)) throw new Error(`unknown field \`${k}\`, expected one of ${KEYS.map((x) => `\`${x}\``).join(', ')}`);
  const s = { ...DEFAULT_SETTINGS, ...o } as Settings;
  if (s.theme !== 'dark' && s.theme !== 'light') throw new Error(`theme: unknown variant \`${String(s.theme)}\`, expected \`dark\` or \`light\``);
  if (s.file_view !== 'list' && s.file_view !== 'tree') throw new Error('file_view: expected `list` or `tree`');
  if (typeof s.show_full_path !== 'boolean') throw new Error('show_full_path: expected a boolean');
  if (typeof s.base_branch !== 'string' || !s.base_branch.trim() || /\s/.test(s.base_branch) || s.base_branch.startsWith('-')) throw new Error(`base_branch: "${String(s.base_branch)}" isn't a valid branch name`);
  const g = s.step_split_gap_seconds;
  if (g !== null && (typeof g !== 'number' || g < 30 || g > 3600)) throw new Error('step_split_gap_seconds must be between 30 and 3600 (or null for automatic)');
  if (!s.extension_groups || typeof s.extension_groups !== 'object' || Array.isArray(s.extension_groups)) throw new Error('extension_groups: expected an object');
  if (!s.subgroups || typeof s.subgroups !== 'object' || Array.isArray(s.subgroups)) throw new Error('subgroups: expected an object');
  for (const [group, subs] of Object.entries(s.subgroups)) {
    if (!subs || typeof subs !== 'object' || Array.isArray(subs)) throw new Error(`subgroups.${group}: expected an object of name → path patterns`);
    for (const [name, globs] of Object.entries(subs)) {
      if (!name.trim() || name === 'All') throw new Error(`subgroups.${group}: "${name}" can't be a subgroup name`);
      if (name === OTHER) {
        if (!Array.isArray(globs) || globs.length) throw new Error(`subgroups.${group}.Other: only marks where Other shows; leave it empty: "Other": []`);
        continue;
      }
      if (!Array.isArray(globs) || !globs.length) throw new Error(`subgroups.${group}.${name}: list at least one path pattern`);
      for (const g of globs) {
        if (typeof g !== 'string' || !g.trim()) throw new Error(`subgroups.${group}.${name}: patterns must be non-empty strings`);
        const err = validateGlob(g);
        if (err) throw new Error(`subgroups.${group}.${name}: ${err}`);
      }
    }
  }
  for (const [name, exts] of Object.entries(s.extension_groups)) {
    if (!name.trim()) throw new Error("extension_groups: group names can't be empty");
    if (!Array.isArray(exts)) throw new Error(`extension_groups.${name}: expected a list of extensions ([] turns the group off)`);
    for (const e of exts) if (typeof e !== 'string' || !/^[A-Za-z0-9_-]+$/.test(e)) throw new Error(`extension_groups.${name}: "${String(e)}" isn't a valid extension; write it without the dot, like "php"`);
  }
  // Default groups the file doesn't mention yet are added after the user's own (as the backend does).
  s.extension_groups = { ...s.extension_groups };
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS.extension_groups)) if (!(k in s.extension_groups)) s.extension_groups[k] = v;
  s.subgroups = { ...s.subgroups };
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS.subgroups)) if (!(k in s.subgroups)) s.subgroups[k] = v;
  return s;
}

/** Lowercased extension without the dot ('' for none). Dotfiles like .env count as their name. */
export function extOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const i = name.lastIndexOf('.');
  return i <= 0 ? '' : name.slice(i + 1).toLowerCase();
}

export interface ExtChip {
  /** Group name, or ".ext" for an extension in no group, or "(no extension)". */
  key: string;
  label: string;
  count: number;
  additions: number;
  deletions: number;
}

const NO_EXT = '(no extension)';
export const OTHER = 'Other';

const extGroupIndex = new WeakMap<Settings['extension_groups'], Map<string, string>>();

function groupIndexFor(groups: Settings['extension_groups']): Map<string, string> {
  let idx = extGroupIndex.get(groups);
  if (!idx) {
    idx = new Map();
    for (const [name, exts] of Object.entries(groups)) {
      for (const e of exts) {
        const lower = e.toLowerCase();
        if (!idx.has(lower)) idx.set(lower, name);
      }
    }
    extGroupIndex.set(groups, idx);
  }
  return idx;
}

/** Which chip a path belongs to. */
export function chipKeyFor(path: string, groups: Settings['extension_groups']): string {
  const ext = extOf(path);
  const group = ext ? groupIndexFor(groups).get(ext) : undefined;
  if (group !== undefined) return group;
  return ext ? `.${ext}` : NO_EXT;
}

type ChipFile = Pick<FileEntry, 'path'> & Partial<Pick<FileEntry, 'additions' | 'deletions'>>;

/** Files, added and removed lines per key. */
function tally(files: ChipFile[], keyOf: (path: string) => string) {
  const totals = new Map<string, { count: number; additions: number; deletions: number }>();
  for (const f of files) {
    const k = keyOf(f.path);
    const t = totals.get(k) ?? { count: 0, additions: 0, deletions: 0 };
    t.count += 1;
    t.additions += f.additions ?? 0;
    t.deletions += f.deletions ?? 0;
    totals.set(k, t);
  }
  return totals;
}

/** Chips for the files in the diff: configured groups first (in file order), then loose extensions. */
export function extChips(files: ChipFile[], groups: Settings['extension_groups']): ExtChip[] {
  const totals = tally(files, (p) => chipKeyFor(p, groups));
  const named = Object.keys(groups).filter((g) => totals.has(g));
  const loose = [...totals.keys()].filter((k) => !(k in groups)).sort();
  return [...named, ...loose].map((key) => ({ key, label: key, ...totals.get(key)! }));
}

/** Files matching the text filter and the selected extension chips (none selected = all). */
export function visibleFiles<F extends Pick<FileEntry, 'path'>>(
  files: F[],
  text: string,
  chips: string[],
  groups: Settings['extension_groups'],
  sub: { rules: Record<string, string[]> | null; selected: string[] } = { rules: null, selected: [] },
): F[] {
  const q = text.trim().toLowerCase();
  const { rules, selected } = sub;
  return files.filter(
    (f) =>
      (!q || f.path.toLowerCase().includes(q)) &&
      (!chips.length || chips.includes(chipKeyFor(f.path, groups))) &&
      (!rules || !selected.length || selected.includes(subgroupOf(f.path, rules))),
  );
}

const MAX_GLOB_CACHE = 512;
const globCache = new Map<string, RegExp>();

/** Validate bracket character classes in a glob pattern (matches backend rules). */
function validateGlob(glob: string): string | null {
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] !== '[') continue;
    let j = i + 1;
    if (j < glob.length && (glob[j] === '!' || glob[j] === '^')) j++;
    const contentStart = j;
    while (j < glob.length && glob[j] !== ']') j++;
    if (j === glob.length) return `unclosed \`[\` in pattern "${glob}"`;
    if (j === contentStart) return `empty character class \`[]\` in pattern "${glob}"`;
    for (let k = contentStart; k < j; ) {
      if (k + 2 < j && glob[k + 1] === '-') {
        if (glob.charCodeAt(k) > glob.charCodeAt(k + 2)) {
          return `invalid character range \`${glob[k]}-${glob[k + 2]}\` in pattern "${glob}"`;
        }
        k += 3;
      } else k++;
    }
    i = j;
  }
  return null;
}

type GlobToken =
  | { kind: 'dstar_slash' }
  | { kind: 'dstar' }
  | { kind: 'star' }
  | { kind: 'qmark' }
  | { kind: 'lit'; ch: string }
  | { kind: 'class'; negated: boolean; chars: Set<string>; ranges: [number, number][] };

const compiledGlobCache = new Map<string, GlobToken[]>();

function compileGlob(glob: string): GlobToken[] {
  const cached = compiledGlobCache.get(glob);
  if (cached) return cached;
  const tokens: GlobToken[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      const tok: GlobToken = slash ? { kind: 'dstar_slash' } : { kind: 'dstar' };
      const prev = tokens[tokens.length - 1];
      // Collapse consecutive ** / **/ tokens to avoid redundant work.
      if (!(prev && (prev.kind === 'dstar' || (prev.kind === 'dstar_slash' && tok.kind === 'dstar_slash')))) {
        tokens.push(tok);
      }
      i += slash ? 2 : 1;
    } else if (c === '*') {
      const prev = tokens[tokens.length - 1];
      if (!prev || prev.kind !== 'star') tokens.push({ kind: 'star' });
    } else if (c === '?') {
      tokens.push({ kind: 'qmark' });
    } else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end < 0) {
        tokens.push({ kind: 'lit', ch: '[' });
      } else {
        let k = i + 1;
        const negated = glob[k] === '!' || glob[k] === '^';
        if (negated) k++;
        const chars = new Set<string>();
        const ranges: [number, number][] = [];
        let valid = k < end;
        while (k < end) {
          if (k + 2 < end && glob[k + 1] === '-') {
            const lo = glob.charCodeAt(k);
            const hi = glob.charCodeAt(k + 2);
            if (lo > hi) {
              valid = false;
              break;
            }
            ranges.push([lo, hi]);
            k += 3;
          } else {
            chars.add(glob[k]);
            k++;
          }
        }
        if (valid) {
          tokens.push({ kind: 'class', negated, chars, ranges });
          i = end;
        } else {
          tokens.push({ kind: 'lit', ch: '[' });
        }
      }
    } else {
      tokens.push({ kind: 'lit', ch: c });
    }
  }
  if (compiledGlobCache.size >= MAX_GLOB_CACHE) compiledGlobCache.clear();
  compiledGlobCache.set(glob, tokens);
  return tokens;
}

function matchClass(tok: Extract<GlobToken, { kind: 'class' }>, ch: string): boolean {
  let hit = tok.chars.has(ch);
  if (!hit && tok.ranges.length) {
    const code = ch.charCodeAt(0);
    for (const [lo, hi] of tok.ranges) {
      if (code >= lo && code <= hi) {
        hit = true;
        break;
      }
    }
  }
  return tok.negated ? !hit : hit;
}

/** Linear-time O(tokens * subject.length) glob matcher — immune to ReDoS. */
function matchTokens(tokens: GlobToken[], subject: string): boolean {
  const n = subject.length;
  let cur = new Uint8Array(n + 1);
  let next = new Uint8Array(n + 1);
  cur[0] = 1;
  for (const tok of tokens) {
    next.fill(0);
    if (tok.kind === 'dstar') {
      let seen = 0;
      for (let i = 0; i <= n; i++) {
        if (cur[i]) seen = 1;
        next[i] = seen;
      }
    } else if (tok.kind === 'dstar_slash') {
      // Matches empty or any prefix ending with '/'.
      let active = 0;
      for (let i = 0; i <= n; i++) {
        if (cur[i]) {
          next[i] = 1;
          active = 1;
        }
        if (active && i > 0 && subject[i - 1] === '/') next[i] = 1;
      }
    } else if (tok.kind === 'star') {
      let active = 0;
      for (let i = 0; i <= n; i++) {
        if (cur[i]) active = 1;
        if (active) next[i] = 1;
        if (i < n && subject[i] === '/') active = 0;
      }
    } else if (tok.kind === 'qmark') {
      for (let i = 0; i < n; i++) if (cur[i] && subject[i] !== '/') next[i + 1] = 1;
    } else if (tok.kind === 'lit') {
      for (let i = 0; i < n; i++) if (cur[i] && subject[i] === tok.ch) next[i + 1] = 1;
    } else {
      for (let i = 0; i < n; i++) if (cur[i] && matchClass(tok, subject[i])) next[i + 1] = 1;
    }
    const tmp = cur;
    cur = next;
    next = tmp;
  }
  return cur[n] === 1;
}

/**
 * Glob → RegExp. `**` spans folders, `*` and `?` stay inside one name, `[A-Z]`
 * is a character class. A pattern without `/` matches the file name only.
 */
export function globToRegExp(glob: string): RegExp {
  let re = globCache.get(glob);
  if (re) return re;
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      const seg = slash ? '(?:.*/)?' : '.*';
      if (!out.endsWith(seg)) out += seg;
      i += slash ? 2 : 1;
    } else if (c === '*') {
      if (!out.endsWith('[^/]*')) out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end < 0 || validateGlob(glob.slice(i, end + 1)) !== null) out += '\\[';
      else {
        const inner = glob.slice(i + 1, end).replace(/\\/g, '\\\\');
        out += `[${inner.startsWith('!') ? `^${inner.slice(1)}` : inner}]`;
        i = end;
      }
    } else out += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
  }
  try {
    re = new RegExp(`^${out}$`);
  } catch {
    re = /^$/;
  }
  if (globCache.size >= MAX_GLOB_CACHE) globCache.clear();
  globCache.set(glob, re);
  return re;
}

export function matchesGlob(path: string, glob: string): boolean {
  const subject = glob.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1);
  return matchTokens(compileGlob(glob), subject);
}

/** The subgroup a path falls into: the last whose patterns match (later ones are narrower), else "Other". */
export function subgroupOf(path: string, subs: Record<string, string[]>): string {
  let match = OTHER;
  for (const [name, globs] of Object.entries(subs)) if (globs.some((g) => matchesGlob(path, g))) match = name;
  return match;
}

/** The group being looked at: the one selected chip, or the only group in the diff. */
export function focusedGroup(files: Pick<FileEntry, 'path'>[], chips: string[], groups: Settings['extension_groups']): string | null {
  if (chips.length) return chips.length === 1 ? chips[0] : null;
  const keys = new Set(files.map((f) => chipKeyFor(f.path, groups)));
  return keys.size === 1 ? [...keys][0] : null;
}

/** Subgroup patterns of a group, if it has any. */
export function subgroupRules(group: string | null, settings: Pick<Settings, 'subgroups'>): Record<string, string[]> | null {
  const subs = group == null ? undefined : settings.subgroups[group];
  return subs && Object.keys(subs).length ? subs : null;
}

/** Subgroup chips for a group's files, in settings order; "Other" goes where `"Other": []` sits, else last. */
export function subChips(files: ChipFile[], subs: Record<string, string[]>): ExtChip[] {
  const totals = tally(files, (p) => subgroupOf(p, subs));
  const order = OTHER in subs ? Object.keys(subs) : [...Object.keys(subs), OTHER];
  return order.filter((k) => totals.has(k)).map((key) => ({ key, label: key, ...totals.get(key)! }));
}

/** Drop selected chips the diff no longer has, so a new step never opens on an empty, hidden selection. */
export function pruneFilters(
  files: Pick<FileEntry, 'path'>[],
  extFilter: string[],
  subFilter: string[],
  settings: Pick<Settings, 'extension_groups' | 'subgroups'>,
): { extFilter: string[]; subFilter: string[] } {
  const groups = settings.extension_groups;
  const present = new Set(files.map((f) => chipKeyFor(f.path, groups)));
  const ext = extFilter.filter((k) => present.has(k));
  if (ext.length !== extFilter.length) return { extFilter: ext, subFilter: [] };
  const group = focusedGroup(files, ext, groups);
  const rules = subgroupRules(group, settings);
  if (!rules) return { extFilter: ext, subFilter: [] };
  const subs = new Set(files.filter((f) => chipKeyFor(f.path, groups) === group).map((f) => subgroupOf(f.path, rules)));
  return { extFilter: ext, subFilter: subFilter.filter((k) => subs.has(k)) };
}
