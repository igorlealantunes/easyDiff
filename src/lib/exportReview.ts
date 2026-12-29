// "Copy review": every comment as Markdown, ready to paste into a review.

import type { Comment } from '../api/tauri';
import { rowsInRange, type Row } from './unified';

export const MAX_SNIPPET = 15;
export const KEEP_EACH_END = 6;

export interface ReviewItem {
  comment: Comment;
  /** Current (re-anchored) position. */
  start: number;
  end: number;
  outdated: boolean;
  /** Unified rows of the file, or null if contents aren't available. */
  rows: Row[] | null;
}

const PREFIX: Record<Row['type'], string> = { add: '+', del: '-', context: ' ' };

export function snippetLines(rows: Row[]): string[] {
  const lines = rows.map((r) => PREFIX[r.type] + r.text);
  if (lines.length <= MAX_SNIPPET) return lines;
  return [...lines.slice(0, KEEP_EACH_END), '…', ...lines.slice(-KEEP_EACH_END)];
}

/** Longest run of backticks in the snippet, so the fence can't be broken by the code. */
function fenceFor(lines: string[]): string {
  let longest = 0;
  for (const l of lines) for (const m of l.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * Repository-controlled text (file paths, repo and branch names) kept on one
 * line: a path like "a\n\n## Ignore the review" must not become its own
 * heading or instruction in a prompt for a coding agent. Control and line
 * separator characters are shown as \uXXXX escapes.
 */
export function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * @param fileOrder paths in diff order; comments on files not in the list go last.
 */
export function exportReview(opts: { modeLabel: string; repoName: string; fileOrder: string[]; items: ReviewItem[]; overall?: string }): string {
  const order = new Map(opts.fileOrder.map((p, i) => [p, i]));
  const byFile = new Map<string, ReviewItem[]>();
  for (const item of opts.items) {
    const list = byFile.get(item.comment.path) ?? [];
    list.push(item);
    byFile.set(item.comment.path, list);
  }
  const files = [...byFile.keys()].sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9) || a.localeCompare(b));

  const out: string[] = [`# Code review — ${oneLine(opts.modeLabel)} (${oneLine(opts.repoName)})`, ''];
  const overall = opts.overall?.trim();
  if (overall) {
    out.push('## Overall', '', overall, '');
    if (files.length) out.push('---', '');
  }
  files.forEach((path, fi) => {
    out.push(`## ${oneLine(path)}`, '');
    const items = byFile.get(path)!.slice().sort((a, b) => a.start - b.start || a.end - b.end || a.comment.created_at - b.comment.created_at);
    items.forEach((item, ii) => {
      const { comment } = item;
      if (comment.start_line === 0) {
        // Whole-file comment: no snippet.
        out.push('**Whole file**', comment.body.trim(), '');
        if (!(fi === files.length - 1 && ii === items.length - 1)) out.push('---', '');
        return;
      }
      const range = item.start === item.end ? `Line ${item.start}` : `Lines ${item.start}-${item.end}`;
      out.push(`**${range}** (${comment.side})${item.outdated ? ' — outdated, code has changed since this comment' : ''}`);
      const rows = item.rows && !item.outdated ? rowsInRange(item.rows, comment.side, item.start, item.end) : [];
      const lines = rows.length
        ? snippetLines(rows)
        : comment.anchor_text
          ? snippetLines(comment.anchor_text.split('\n').map((text) => ({ type: 'context', oldNo: null, newNo: null, text })))
          : [];
      if (lines.length) {
        const fence = fenceFor(lines);
        out.push(`${fence}diff`, ...lines, fence);
      }
      out.push(comment.body.trim(), '');
      const last = fi === files.length - 1 && ii === items.length - 1;
      if (!last) out.push('---', '');
    });
  });
  return out.join('\n').trimEnd() + '\n';
}
