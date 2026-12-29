// Minimap model: the rows a file's unified diff renders, and cheap colour runs
// for each row. Built lazily, only for files the minimap is drawing.

import { parseDiffFromFile, type FileDiffMetadata } from '@pierre/diffs';
import { LINE_HEIGHT, SEPARATOR_HEIGHT } from './metrics';

export const RowKind = { Context: 0, Add: 1, Del: 2, Separator: 3 } as const;
export type RowKind = (typeof RowKind)[keyof typeof RowKind];

export const Tok = { Plain: 0, Punct: 1, Keyword: 2, Type: 3, Func: 4, String: 5, Number: 6, Comment: 7 } as const;
export type Tok = (typeof Tok)[keyof typeof Tok];

/** [startColumn, length, Tok] triples, flattened. */
export type Runs = number[];

export interface FileModel {
  kinds: Uint8Array;
  texts: string[];
  /** Row top in line units (a separator is taller than a line). */
  tops: Float32Array;
  totalUnits: number;
  runs: (Runs | undefined)[];
}

const SEPARATOR_UNITS = SEPARATOR_HEIGHT / LINE_HEIGHT;

/** Rows in the order the unified diff renders them. */
export function buildModel(oldText: string | null, newText: string | null, name: string, parsed?: FileDiffMetadata): FileModel {
  const diff: FileDiffMetadata =
    parsed ??
    parseDiffFromFile(oldText == null ? null : { name, contents: oldText }, newText == null ? null : { name, contents: newText } as never);
  const kinds: number[] = [];
  const texts: string[] = [];
  const sep = () => {
    kinds.push(RowKind.Separator);
    texts.push('');
  };
  const push = (kind: RowKind, lines: string[], from: number, n: number) => {
    for (let i = 0; i < n; i++) {
      kinds.push(kind);
      texts.push((lines[from + i] ?? '').replace(/\r?\n$/, ''));
    }
  };
  for (const h of diff.hunks) {
    if (h.collapsedBefore > 0) sep();
    for (const c of h.hunkContent) {
      if (c.type === 'context') push(RowKind.Context, diff.additionLines, c.additionLineIndex, c.lines);
      else {
        push(RowKind.Del, diff.deletionLines, c.deletionLineIndex, c.deletions);
        push(RowKind.Add, diff.additionLines, c.additionLineIndex, c.additions);
      }
    }
  }
  const last = diff.hunks[diff.hunks.length - 1];
  if (last && !diff.isPartial && last.additionLineIndex + last.additionCount < diff.additionLines.length) sep();

  const tops = new Float32Array(kinds.length);
  let y = 0;
  for (let i = 0; i < kinds.length; i++) {
    tops[i] = y;
    y += kinds[i] === RowKind.Separator ? SEPARATOR_UNITS : 1;
  }
  return { kinds: Uint8Array.from(kinds), texts, tops, totalUnits: y, runs: new Array(kinds.length) };
}

const KEYWORDS = new Set(
  (
    'if else for while do switch case break continue return function fn func def class interface type enum ' +
    'const let var new delete try catch finally throw throws import export from as default extends implements ' +
    'public private protected static readonly abstract async await yield void null true false undefined this self ' +
    'use namespace package struct impl trait pub mut match where in of is not and or with lambda pass raise elif ' +
    'echo require include fn go defer select chan map range'
  ).split(' '),
);

const isIdentStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
const isIdent = (c: number) => isIdentStart(c) || (c >= 48 && c <= 57);
const isDigit = (c: number) => c >= 48 && c <= 57;
const TAB = 2;

/** Colour runs for one line, up to `maxCols` columns. Whitespace makes gaps. */
export function tokenize(line: string, maxCols: number): Runs {
  const out: Runs = [];
  let col = 0;
  let i = 0;
  const n = line.length;
  const emit = (len: number, tok: Tok) => {
    if (col >= maxCols) return;
    const l = Math.min(len, maxCols - col);
    // Merge with the previous run when adjacent and the same colour.
    const k = out.length;
    if (k && out[k - 1] === tok && out[k - 3] + out[k - 2] === col) out[k - 2] += l;
    else out.push(col, l, tok);
  };
  const trimmed = line.trimStart();
  const commentLine = /^(\/\/|#(?![[!{])|\/\*|\*|--|<!--)/.test(trimmed);
  while (i < n && col < maxCols) {
    const c = line.charCodeAt(i);
    if (c === 32) {
      col++;
      i++;
      continue;
    }
    if (c === 9) {
      col += TAB;
      i++;
      continue;
    }
    if (c === 10 || c === 13) break;
    if (commentLine) {
      const rest = line.length - i;
      emit(rest, Tok.Comment);
      break;
    }
    const start = i;
    let tok: Tok;
    if (c === 34 || c === 39 || c === 96) {
      i++;
      while (i < n && line.charCodeAt(i) !== c) i += line.charCodeAt(i) === 92 ? 2 : 1;
      i = Math.min(n, i + 1);
      tok = Tok.String;
    } else if (c === 47 && line.charCodeAt(i + 1) === 47) {
      emit(n - i, Tok.Comment);
      break;
    } else if (isDigit(c)) {
      while (i < n && (isIdent(line.charCodeAt(i)) || line.charCodeAt(i) === 46)) i++;
      tok = Tok.Number;
    } else if (isIdentStart(c)) {
      while (i < n && isIdent(line.charCodeAt(i))) i++;
      const word = line.slice(start, i);
      if (KEYWORDS.has(word)) tok = Tok.Keyword;
      else if (line.charCodeAt(i) === 40) tok = Tok.Func;
      else if (c >= 65 && c <= 90) tok = Tok.Type;
      else tok = Tok.Plain;
    } else {
      while (i < n) {
        const d = line.charCodeAt(i);
        if (d === 32 || d === 9 || isIdentStart(d) || isDigit(d) || d === 34 || d === 39 || d === 96) break;
        i++;
      }
      tok = Tok.Punct;
    }
    // Tabs inside a token are rare; count characters as columns.
    emit(i - start, tok);
    col += i - start;
  }
  return out;
}
