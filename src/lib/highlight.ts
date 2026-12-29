// Term highlighting inside the diffs' shadow DOM with the CSS Custom Highlight
// API: ranges are painted by `::highlight(...)` rules (see UNSAFE_CSS), so the
// library's DOM is never touched. Two layers: the term selected in a file
// (its other occurrences in that file) and the content search (every file).

export interface Term {
  text: string;
  caseSensitive: boolean;
  /** Only matches not touching other word characters (identifier selections). */
  wholeWord: boolean;
}

const WORD = /\w/;

/** A selected identifier matches whole words, case-sensitively; other selections match anywhere. */
export function selectionTerm(text: string): Term | null {
  const t = text.trim();
  if (t.length < 2 || t.length > 200 || t.includes('\n')) return null;
  return { text: t, caseSensitive: true, wholeWord: /^[\w$]+$/.test(t) };
}

/** Search box query: smart case (any capital makes it case-sensitive). */
export function searchTerm(query: string): Term | null {
  const t = query.trim();
  if (!t) return null;
  return { text: t, caseSensitive: t !== t.toLowerCase(), wholeWord: false };
}

/**
 * Lowercased `line`, plus (only when lowercasing changed the length, e.g.
 * "İ" -> "i̇") a map from each lowercased offset to the original offset.
 */
function foldCase(line: string): { hay: string; map: number[] | null } {
  const hay = line.toLowerCase();
  if (hay.length === line.length) return { hay, map: null };
  let out = '';
  const map: number[] = [];
  for (let i = 0; i < line.length; ) {
    const cp = line.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const lower = ch.toLowerCase();
    for (let k = 0; k < lower.length; k++) map.push(i);
    out += lower;
    i += ch.length;
  }
  map.push(line.length);
  return { hay: out, map };
}

/** [start, end) offsets of every non-overlapping match, in `line`'s own offsets. */
export function findMatches(line: string, term: Term): [number, number][] {
  const { hay, map } = term.caseSensitive ? { hay: line, map: null } : foldCase(line);
  const needle = term.caseSensitive ? term.text : term.text.toLowerCase();
  const out: [number, number][] = [];
  if (!needle) return out;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
    if (map) {
      // Offsets of the folded text don't line up with the DOM text: translate.
      out.push([map[i], map[i + needle.length]]);
      continue;
    }
    const end = i + needle.length;
    if (term.wholeWord && (WORD.test(line[i - 1] ?? '') || WORD.test(line[end] ?? ''))) {
      i = i + 1 - needle.length;
      continue;
    }
    out.push([i, end]);
  }
  return out;
}

export const matchesLine = (line: string, term: Term) => findMatches(line, term).length > 0;

export const SAME_HIGHLIGHT = 'easydiff-same';
export const SEARCH_HIGHLIGHT = 'easydiff-search';

function registry(): HighlightRegistry | null {
  return typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight === 'function' ? CSS.highlights : null;
}

/** A fresh, empty highlight registered under `name`. Replacing it (rather than clearing ranges in place) invalidates the old paint. */
function freshHighlight(name: string): Highlight | null {
  const reg = registry();
  if (!reg) return null;
  const h = new Highlight();
  reg.set(name, h);
  return h;
}

/** Diff hosts painted last time: their old highlights must be repainted away too. */
let lastHosts = new Set<Element>();
/** The terms painted last time; a repaint is forced only when they change. */
let lastTerms = '';
/** Live Highlight objects & per-shadow-root ranges so mutations only repaint the touched root. */
let activeSameHl: Highlight | null = null;
let activeSearchHl: Highlight | null = null;
let rangesByRoot = new Map<ShadowRoot, { same: Range[]; search: Range[] }>();

/**
 * WebKit can leave slivers of removed highlights on screen until something
 * else repaints those rows. Nudging opacity for one frame repaints each
 * touched diff in full.
 */
function repaint(hosts: Iterable<Element>) {
  const els = [...hosts].filter((h): h is HTMLElement => h instanceof HTMLElement && h.isConnected);
  if (!els.length) return;
  for (const el of els) el.style.opacity = '0.999';
  requestAnimationFrame(() => {
    for (const el of els) el.style.opacity = '';
  });
}

/** Add a range for each match of `term` in the code rows under `root`, returning the created ranges. */
function paintRows(root: ShadowRoot, term: Term, into: Highlight): Range[] {
  const added: Range[] = [];
  for (const row of root.querySelectorAll<HTMLElement>('[data-line][data-line-type]')) {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
    const text = nodes.map((n) => n.data).join('');
    const matches = findMatches(text, term);
    if (!matches.length) continue;
    let node = 0;
    let offset = 0;
    // Map a row offset to (text node, offset in it); `end` prefers the earlier node.
    const locate = (pos: number, end: boolean): [Text, number] => {
      while (node < nodes.length - 1 && (end ? pos > offset + nodes[node].length : pos >= offset + nodes[node].length)) {
        offset += nodes[node].length;
        node++;
      }
      return [nodes[node], pos - offset];
    };
    for (const [start, end] of matches) {
      const range = document.createRange();
      range.setStart(...locate(start, false));
      range.setEnd(...locate(end, true));
      into.add(range);
      added.push(range);
    }
  }
  return added;
}

/** The open shadow root of the diff rendered in a file section. */
export function diffRoot(section: Element): ShadowRoot | null {
  return section.querySelector('diffs-container')?.shadowRoot ?? null;
}

/**
 * Incrementally repaint only a single mutated shadow root (when terms haven't changed).
 */
export function paintSingleRoot(root: ShadowRoot, path: string, same: { path: string; term: Term } | null, search: Term | null): void {
  if (!activeSameHl || !activeSearchHl) return;
  // Prune any detached shadow roots so collapsed/unmounted diffs don't leak.
  for (const [r, prev] of rangesByRoot) {
    if (!r.host.isConnected) {
      for (const rng of prev.same) activeSameHl.delete(rng);
      for (const rng of prev.search) activeSearchHl.delete(rng);
      rangesByRoot.delete(r);
      lastHosts.delete(r.host);
    }
  }
  const prev = rangesByRoot.get(root);
  if (prev) {
    for (const r of prev.same) activeSameHl.delete(r);
    for (const r of prev.search) activeSearchHl.delete(r);
  }
  if (!root.host.isConnected) {
    rangesByRoot.delete(root);
    lastHosts.delete(root.host);
    return;
  }
  const searchRanges = search ? paintRows(root, search, activeSearchHl) : [];
  const sameRanges = same?.path === path ? paintRows(root, same.term, activeSameHl) : [];
  rangesByRoot.set(root, { same: sameRanges, search: searchRanges });
  lastHosts.add(root.host);
}

/**
 * Repaint both layers under `container`: `same` in its file only, `search` in
 * every file. Returns the shadow roots it looked at, so callers can watch them.
 */
export function paintTerms(container: HTMLElement, same: { path: string; term: Term } | null, search: Term | null): ShadowRoot[] {
  const sameHl = freshHighlight(SAME_HIGHLIGHT);
  const searchHl = freshHighlight(SEARCH_HIGHLIGHT);
  activeSameHl = sameHl;
  activeSearchHl = searchHl;
  rangesByRoot = new Map();
  const roots: ShadowRoot[] = [];
  const touched = lastHosts;
  lastHosts = new Set();
  const terms = JSON.stringify([same, search]);
  const changed = terms !== lastTerms;
  lastTerms = terms;
  if (!sameHl || !searchHl || (!same && !search)) {
    if (changed) repaint(touched);
    return roots;
  }
  for (const section of container.querySelectorAll<HTMLElement>('section[data-path]')) {
    const isSame = same?.path === section.dataset.path;
    if (!isSame && !search) continue;
    const root = diffRoot(section);
    if (!root) continue;
    roots.push(root);
    const searchRanges = search ? paintRows(root, search, searchHl) : [];
    const sameRanges = isSame ? paintRows(root, same!.term, sameHl) : [];
    rangesByRoot.set(root, { same: sameRanges, search: searchRanges });
    lastHosts.add(root.host);
  }
  if (changed) repaint(new Set([...touched, ...lastHosts]));
  return roots;
}

/** Text selected inside a diff's shadow root (WebKit reports it through composed ranges). */
export function selectedText(root: ShadowRoot | null): string {
  const sel = document.getSelection();
  if (!sel) return '';
  const composed = (sel as Selection & { getComposedRanges?: (...a: unknown[]) => StaticRange[] }).getComposedRanges;
  if (root && composed) {
    let ranges: StaticRange[] | undefined;
    try {
      ranges = composed.call(sel, { shadowRoots: [root] });
    } catch {
      try {
        ranges = composed.call(sel, root);
      } catch {
        ranges = undefined;
      }
    }
    const r = ranges?.[0];
    if (r && !r.collapsed) {
      const range = document.createRange();
      range.setStart(r.startContainer, r.startOffset);
      range.setEnd(r.endContainer, r.endOffset);
      return range.toString();
    }
  }
  return sel.toString();
}
