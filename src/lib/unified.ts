// Full unified row list for a file (every line of the file, in diff order),
// built from the parsed hunks plus the full old/new contents.

import { parseDiffFromFile, type FileDiffMetadata } from '@pierre/diffs';
import type { Side } from '../api/tauri';

export interface Row {
  type: 'context' | 'add' | 'del';
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

export function splitLines(text: string | null): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const cache = new WeakMap<object, Row[]>();
const metaCache = new WeakMap<object, FileDiffMetadata>();

/** Parse a file's diff once (per contents object): parsing is the costly part, shared by the minimap and the comment/export rows. */
export function parseDiff(oldText: string | null, newText: string | null, path = 'file'): FileDiffMetadata {
  return parseDiffFromFile(oldText == null ? null : { name: path, contents: oldText }, newText == null ? null : { name: path, contents: newText } as never);
}

export function diffMeta(contents: { old: string | null; new: string | null }, path?: string): FileDiffMetadata {
  let meta = metaCache.get(contents);
  if (!meta) {
    meta = parseDiff(contents.old, contents.new, path);
    metaCache.set(contents, meta);
  }
  return meta;
}

export function unifiedRows(oldText: string | null, newText: string | null, path = 'file', parsed?: FileDiffMetadata): Row[] {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const rows: Row[] = [];
  let o = 1;
  let n = 1;
  const context = (count: number) => {
    for (let i = 0; i < count; i++, o++, n++) rows.push({ type: 'context', oldNo: o, newNo: n, text: newLines[n - 1] ?? '' });
  };
  if (oldText === newText) {
    context(newLines.length);
    return rows;
  }
  const meta = parsed ?? parseDiff(oldText, newText, path);
  for (const h of meta.hunks) {
    // Unchanged lines before this hunk.
    if (h.additionStart > 0) context(Math.max(0, h.additionStart - n));
    for (const c of h.hunkContent) {
      if (c.type === 'context') context(c.lines);
      else {
        for (let i = 0; i < c.deletions; i++, o++) rows.push({ type: 'del', oldNo: o, newNo: null, text: oldLines[o - 1] ?? '' });
        for (let i = 0; i < c.additions; i++, n++) rows.push({ type: 'add', oldNo: null, newNo: n, text: newLines[n - 1] ?? '' });
      }
    }
  }
  if (newLines.length >= n) context(newLines.length - n + 1);
  return rows;
}

/** Cached per (old, new) contents object. */
export function rowsFor(contents: { old: string | null; new: string | null }, path?: string): Row[] {
  let rows = cache.get(contents);
  if (!rows) {
    rows = unifiedRows(contents.old, contents.new, path, diffMeta(contents, path));
    cache.set(contents, rows);
  }
  return rows;
}

/** Rows from line `start` to `end` on `side`, including interleaved lines of the other side. */
export function rowsInRange(rows: Row[], side: Side, start: number, end: number): Row[] {
  const no = (r: Row) => (side === 'old' ? r.oldNo : r.newNo);
  const first = rows.findIndex((r) => no(r) === start);
  let last = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (no(rows[i]) === end) {
      last = i;
      break;
    }
  }
  if (first < 0 || last < first) return [];
  return rows.slice(first, last + 1);
}
