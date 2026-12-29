import { describe, expect, test } from 'bun:test';
import { findMatches } from '../src/lib/highlight';
import { groupSteps } from '../src/lib/steps';
import type { Snapshot } from '../src/api/tauri';

describe('findMatches', () => {
  test('offsets stay within the original text when lowercasing changes length', () => {
    const line = 'İİabc';
    const m = findMatches(line, { text: 'abc', caseSensitive: false, wholeWord: false });
    expect(m).toEqual([[2, 5]]);
    expect(line.slice(m[0][0], m[0][1])).toBe('abc');
  });
});

describe('groupSteps', () => {
  const snap = (n: number, t: number, source: Snapshot['source'] = 'capture'): Snapshot => ({
    repo_path: '/r', n, tree: `t${n}`, commit: `c${n}`, created_at: t, changed_at: t, source, label: null, files_changed: 1, additions: 1, deletions: 0,
  });
  test('a manual snapshot ("close the current step") ends the step', () => {
    const steps = groupSteps([snap(0, 0, 'baseline'), snap(1, 1000, 'manual'), snap(2, 2000)], 60_000);
    expect(steps.map((s) => [s.fromN, s.toN])).toEqual([[0, 1], [1, 2]]);
  });
});
