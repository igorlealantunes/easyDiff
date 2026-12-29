import { expect, test } from 'bun:test';
import { buildModel, RowKind, Tok, tokenize } from '../src/lib/minimap';

const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join('\n') + '\n';

test('rows follow the unified diff: separators, context, deletions then additions', () => {
  const old = lines(40, (i) => `line ${i}`);
  const next = old.replace('line 20\n', 'line twenty\nline 20b\n');
  const m = buildModel(old, next, 'a.txt');
  const kinds = [...m.kinds];
  expect(kinds[0]).toBe(RowKind.Separator);
  expect(kinds.at(-1)).toBe(RowKind.Separator);
  const del = kinds.indexOf(RowKind.Del);
  expect(m.texts[del]).toBe('line 20');
  expect(kinds.slice(del, del + 3)).toEqual([RowKind.Del, RowKind.Add, RowKind.Add]);
  expect(m.texts.slice(del + 1, del + 3)).toEqual(['line twenty', 'line 20b']);
  // Separators are taller than lines.
  expect(m.tops[1] - m.tops[0]).toBeGreaterThan(1);
  expect(m.totalUnits).toBeGreaterThan(kinds.length);
});

test('a new file is all additions', () => {
  const m = buildModel(null, 'a\nb\n', 'new.ts');
  expect([...m.kinds]).toEqual([RowKind.Add, RowKind.Add]);
});

test('tokenize gives coloured runs with gaps for whitespace', () => {
  const r = tokenize('  if (x) return "hi"; // done', 200);
  const toks: [number, number, number][] = [];
  for (let i = 0; i < r.length; i += 3) toks.push([r[i], r[i + 1], r[i + 2]]);
  expect(toks[0]).toEqual([2, 2, Tok.Keyword]);
  expect(toks.find((t) => t[2] === Tok.String)).toEqual([16, 4, Tok.String]);
  expect(toks.at(-1)![2]).toBe(Tok.Comment);
  expect(tokenize('foo(1)', 200)).toContain(Tok.Func);
  expect(tokenize('// all comment', 200)).toEqual([0, 14, Tok.Comment]);
});

test('tokenize stops at the column limit', () => {
  const r = tokenize('x'.repeat(500), 90);
  expect(r).toEqual([0, 90, Tok.Plain]);
});
