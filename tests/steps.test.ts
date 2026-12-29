import { describe, expect, test } from 'bun:test';
import type { Snapshot } from '../src/api/tauri';
import { autoThreshold, groupSteps, lastApprovedN, rangesOverlap, stepApproval } from '../src/lib/steps';

const SEC = 1000;
const MIN = 60 * SEC;

/** Build captures from a list of [gapBeforeMs, source?] pairs. Each capture takes 1.5s after its first edit. */
function captures(spec: Array<number | [number, Snapshot['source'], string?]>): Snapshot[] {
  let t = 1_000_000;
  const snaps: Snapshot[] = [
    { repo_path: '/r', n: 0, tree: 't0', commit: 'c0', created_at: t, changed_at: t, source: 'baseline', label: null, files_changed: 0, additions: 0, deletions: 0 },
  ];
  spec.forEach((item, i) => {
    const [gap, source, label] = Array.isArray(item) ? item : [item, 'capture' as const];
    const changed = t + gap;
    t = changed + 1500;
    snaps.push({ repo_path: '/r', n: i + 1, tree: `t${i + 1}`, commit: `c${i + 1}`, created_at: t, changed_at: changed, source, label: label ?? null, files_changed: 1, additions: 1, deletions: 0 });
  });
  return snaps;
}

/** Three bursts: captures 3-8s apart, separated by 12 and 25 minute pauses. */
const session = captures([5 * SEC, 3 * SEC, 8 * SEC, 4 * SEC, 12 * MIN, 6 * SEC, 3 * SEC, 5 * SEC, 25 * MIN, 4 * SEC, 7 * SEC]);

describe('groupSteps', () => {
  test('splits at gaps over the threshold', () => {
    const steps = groupSteps(session, 5 * MIN);
    expect(steps.map((s) => [s.fromN, s.toN])).toEqual([
      [0, 4],
      [4, 8],
      [8, 11],
    ]);
    expect(steps.map((s) => s.index)).toEqual([1, 2, 3]);
  });

  test('a larger threshold merges steps, a tiny one splits every capture', () => {
    expect(groupSteps(session, 20 * MIN).length).toBe(2);
    expect(groupSteps(session, 2 * SEC).length).toBe(11);
  });

  test('a checkpoint always closes the step, whatever the threshold', () => {
    const snaps = captures([5 * SEC, [3 * SEC, 'checkpoint', 'Stop hook'], 4 * SEC, 6 * SEC]);
    const steps = groupSteps(snaps, 60 * MIN);
    expect(steps.map((s) => [s.fromN, s.toN, s.label])).toEqual([
      [0, 2, 'Stop hook'],
      [2, 4, null],
    ]);
  });

  test('uses the gap before the first edit, not the capture time, so long bursts stay together', () => {
    // Continuous editing: captures every 2s for 20 minutes is one step.
    const busy = captures(Array.from({ length: 600 }, () => 500));
    expect(groupSteps(busy, 60 * SEC).length).toBe(1);
  });
});

describe('autoThreshold', () => {
  test('lands between work gaps (seconds) and review pauses (minutes)', () => {
    const t = autoThreshold(session);
    expect(t).toBeGreaterThan(30 * SEC);
    expect(t).toBeLessThan(12 * MIN);
    expect(groupSteps(session, t).length).toBe(3);
  });

  test('defaults to 5 minutes with too little history', () => {
    expect(autoThreshold(captures([4 * SEC]))).toBe(5 * MIN);
  });

  test('is clamped to 30s - 60min', () => {
    const t = autoThreshold(captures([2 * SEC, 3 * SEC, 4 * SEC, 5 * 60 * MIN, 3 * SEC]));
    expect(t).toBeLessThanOrEqual(60 * MIN);
    expect(t).toBeGreaterThanOrEqual(30 * SEC);
  });
});

describe('approval', () => {
  test('survives regrouping because it is stored per capture', () => {
    const approved = new Set(groupSteps(session, 5 * MIN)[0].captures.map((c) => c.commit));
    const fine = groupSteps(session, 2 * SEC);
    expect(fine.slice(0, 4).every((s) => stepApproval(s, approved) === 'approved')).toBe(true);
    expect(stepApproval(fine[4], approved)).toBe('none');
    const coarse = groupSteps(session, 20 * MIN);
    expect(stepApproval(coarse[0], approved)).toBe('partial');
  });

  test('lastApprovedN is the end of the approved prefix', () => {
    expect(lastApprovedN(session, new Set(['c1', 'c2', 'c3', 'c5']))).toBe(3);
    expect(lastApprovedN(session, new Set())).toBe(0);
  });
});

test('rangesOverlap', () => {
  expect(rangesOverlap(0, 4, 0, 4)).toBe(true);
  expect(rangesOverlap(0, 4, 4, 8)).toBe(false);
  expect(rangesOverlap(2, 6, 4, 8)).toBe(true);
});

test('regrouping 2,000 captures is fast', () => {
  const many = captures(Array.from({ length: 2000 }, (_, i) => (i % 40 === 0 ? 15 * MIN : 3 * SEC)));
  const t0 = performance.now();
  for (let i = 0; i < 10; i++) groupSteps(many, autoThreshold(many));
  const per = (performance.now() - t0) / 10;
  expect(groupSteps(many, autoThreshold(many)).length).toBe(50);
  expect(per).toBeLessThan(5);
});
