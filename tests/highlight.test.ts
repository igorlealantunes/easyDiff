import { expect, test } from 'bun:test';
import { findMatches, searchTerm, selectionTerm } from '../src/lib/highlight';

test('a selected identifier matches whole words only, case-sensitively', () => {
  const t = selectionTerm('name')!;
  expect(t.wholeWord).toBe(true);
  const line = "formattedName: is_array($name) ? self::optionalString($name, 'formattedName') : $names";
  expect(findMatches(line, t).map(([s]) => line.slice(s - 1, s + 4))).toEqual(['$name', '$name']);
  expect(findMatches('$Name', t)).toEqual([]);
});

test('a $variable selection matches the variable', () => {
  const line = '$name = $data; foo($name, $named)';
  expect(findMatches(line, selectionTerm('$name')!)).toEqual([[0, 5], [19, 24]]);
});

test('non-identifier selections match anywhere; blank, one-char and multi-line selections are ignored', () => {
  expect(findMatches('a->b->c', selectionTerm('->')!)).toEqual([[1, 3], [4, 6]]);
  expect(selectionTerm(' x ')).toBeNull();
  expect(selectionTerm('a\nb')).toBeNull();
});

test('search is smart-case and matches inside words', () => {
  expect(searchTerm('name')!.caseSensitive).toBe(false);
  expect(searchTerm('Name')!.caseSensitive).toBe(true);
  expect(findMatches('formattedName $name', searchTerm('name')!)).toEqual([[9, 13], [15, 19]]);
  expect(findMatches('formattedName $name', searchTerm('Name')!)).toEqual([[9, 13]]);
  expect(searchTerm('   ')).toBeNull();
});
