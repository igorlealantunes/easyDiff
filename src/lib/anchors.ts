// Comment anchoring: a comment stores its line numbers plus the text of the
// commented lines. When the file changes, look for that text near the old
// position (±50 lines) and re-attach; otherwise mark the comment outdated.

import type { Comment, Side } from '../api/tauri';
import { splitLines } from './unified';

export const SEARCH_RADIUS = 50;

export interface Anchored {
  comment: Comment;
  start: number;
  end: number;
  outdated: boolean;
}

/** A comment on a whole file has no lines: start_line 0. */
export const isFileComment = (c: Pick<Comment, 'start_line' | 'path'>) => c.start_line === 0 && c.path !== '';
/** The review's overall comment: no path. One per view. */
export const isOverallComment = (c: Pick<Comment, 'path'>) => c.path === '';

export function anchorText(text: string | null, start: number, end: number): string {
  return splitLines(text).slice(start - 1, end).join('\n');
}

export function sideText(contents: { old: string | null; new: string | null }, side: Side): string | null {
  return side === 'old' ? contents.old : contents.new;
}

/** Re-anchor a comment against the current text of its side. */
export function anchor(comment: Comment, text: string | null): Anchored {
  const lines = splitLines(text);
  const span = comment.end_line - comment.start_line;
  // Line endings alone (CRLF <-> LF) don't make a comment outdated.
  const noCR = (l: string | undefined) => (l != null && l.endsWith('\r') ? l.slice(0, -1) : l);
  const want = comment.anchor_text.split('\n').map(noCR);
  const matchesAt = (start: number) => {
    if (start < 1 || start + span > lines.length) return false;
    for (let i = 0; i <= span; i++) if (noCR(lines[start - 1 + i]) !== want[i]) return false;
    return true;
  };
  if (matchesAt(comment.start_line)) {
    return { comment, start: comment.start_line, end: comment.end_line, outdated: false };
  }
  // Nearest match first: +1, -1, +2, -2, ...
  for (let d = 1; d <= SEARCH_RADIUS; d++) {
    for (const start of [comment.start_line + d, comment.start_line - d]) {
      if (matchesAt(start)) return { comment, start, end: start + span, outdated: false };
    }
  }
  const max = Math.max(1, lines.length);
  const start = Math.min(comment.start_line, max);
  return { comment, start, end: Math.min(Math.max(start, comment.end_line), max), outdated: true };
}
