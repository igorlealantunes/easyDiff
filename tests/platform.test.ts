import { expect, test } from 'bun:test';
import { shortcut } from '../src/lib/platform';

test('shortcuts use each platform’s key names', () => {
  expect(shortcut('⌘⇧C', true)).toBe('⌘⇧C');
  expect(shortcut('⌘⇧C', false)).toBe('Ctrl+Shift+C');
  expect(shortcut('⌘↵', false)).toBe('Ctrl+Enter');
  expect(shortcut('⌘,', false)).toBe('Ctrl+,');
});
