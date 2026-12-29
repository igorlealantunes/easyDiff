// Review steps: the backend records small captures of the working tree; a
// step is a burst of captures. A new step starts after a quiet gap of at least
// `threshold`, or right after an agent checkpoint (Stop hook). Grouping is a
// pure function, so changing the threshold regroups instantly.

import type { Snapshot } from '../api/tauri';

export interface Step {
  /** 1-based, oldest first. */
  index: number;
  /** Snapshot just before the step (the diff's base). */
  fromN: number;
  /** Last capture in the step (the diff's target). */
  toN: number;
  captures: Snapshot[];
  /** When the first edit of the step happened. */
  startAt: number;
  /** When the last capture was taken. */
  endAt: number;
  /** Label of the checkpoint that closed the step, if any. */
  label: string | null;
}

export const MIN_GAP_MS = 30_000;
export const MAX_GAP_MS = 60 * 60_000;
export const DEFAULT_GAP_MS = 5 * 60_000;
/** The automatic threshold never goes below this: shorter pauses are "still working". */
const AUTO_FLOOR_MS = 60_000;

const changedAt = (s: Snapshot) => (s.changed_at > 0 ? s.changed_at : s.created_at);
/** Agent checkpoints and the "close the current step" button both end a step. */
const isBoundary = (s: Snapshot) => s.source === 'checkpoint' || s.source === 'manual';

/** Captures only (no baseline), in order. */
export function capturesOf(snapshots: Snapshot[]): Snapshot[] {
  return snapshots.filter((s) => s.n > 0).sort((a, b) => a.n - b.n);
}

/** Quiet time before capture `cur`: from the previous capture to the first edit after it. */
export function gapBefore(prev: Snapshot, cur: Snapshot): number {
  return Math.max(0, changedAt(cur) - prev.created_at);
}

export function groupSteps(snapshots: Snapshot[], thresholdMs: number): Step[] {
  const caps = capturesOf(snapshots);
  const steps: Step[] = [];
  let current: Snapshot[] = [];
  const close = () => {
    if (!current.length) return;
    const first = current[0];
    const last = current[current.length - 1];
    steps.push({
      index: steps.length + 1,
      fromN: first.n - 1,
      toN: last.n,
      captures: current,
      startAt: changedAt(first),
      endAt: last.created_at,
      label: isBoundary(last) ? last.label : null,
    });
    current = [];
  };
  caps.forEach((cap, i) => {
    const prev = caps[i - 1];
    if (prev && (isBoundary(prev) || gapBefore(prev, cap) >= thresholdMs)) close();
    current.push(cap);
  });
  close();
  return steps;
}

/** Gaps between consecutive captures, skipping those right after a checkpoint (already a boundary). */
export function captureGaps(snapshots: Snapshot[]): number[] {
  const caps = capturesOf(snapshots);
  const gaps: number[] = [];
  for (let i = 1; i < caps.length; i++) {
    if (!isBoundary(caps[i - 1])) gaps.push(gapBefore(caps[i - 1], caps[i]));
  }
  return gaps;
}

const clamp = (ms: number) => Math.min(MAX_GAP_MS, Math.max(MIN_GAP_MS, ms));

/**
 * Pick the threshold at the natural break between "agent working" gaps
 * (seconds) and "human reviewing" gaps (minutes): the largest jump between
 * consecutive gaps on a log scale whose upper side is at least a minute.
 * The threshold is the geometric mean of the two sides of that jump.
 */
export function autoThreshold(snapshots: Snapshot[]): number {
  const gaps = captureGaps(snapshots)
    .map((g) => Math.max(g, 1000))
    .sort((a, b) => a - b);
  if (gaps.length < 3) return DEFAULT_GAP_MS;
  let best = -1;
  let bestJump = 0;
  for (let i = 1; i < gaps.length; i++) {
    if (gaps[i] < AUTO_FLOOR_MS) continue;
    const jump = Math.log(gaps[i]) - Math.log(gaps[i - 1]);
    if (jump > bestJump) {
      bestJump = jump;
      best = i;
    }
  }
  // No clear break (less than 2x): everything is one rhythm.
  if (best < 0 || bestJump < Math.log(2)) {
    return gaps[gaps.length - 1] >= AUTO_FLOOR_MS ? clamp(gaps[gaps.length - 1]) : DEFAULT_GAP_MS;
  }
  return clamp(Math.sqrt(gaps[best - 1] * gaps[best]));
}

export type Approval = 'approved' | 'partial' | 'none';

export function stepApproval(step: Step, approved: Set<string>): Approval {
  const n = step.captures.filter((c) => approved.has(c.commit)).length;
  return n === 0 ? 'none' : n === step.captures.length ? 'approved' : 'partial';
}

/** Last capture `n` such that every capture up to it is approved (0 if none). */
export function lastApprovedN(snapshots: Snapshot[], approved: Set<string>): number {
  let last = 0;
  for (const c of capturesOf(snapshots)) {
    if (!approved.has(c.commit)) break;
    last = c.n;
  }
  return last;
}

/** Does a comment written on snapshot range (a, b] overlap the step's range (from, to]? */
export function rangesOverlap(a: number, b: number, from: number, to: number): boolean {
  return a < to && b > from;
}

/** Human duration: "45s", "12 min", "1h 5m". */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`;
}
