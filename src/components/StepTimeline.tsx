import { Camera, Check, CircleDashed, Flag, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { getApi } from '../api/tauri';
import { plural, timeAgo } from '../lib/format';
import { formatDuration, stepApproval, type Step } from '../lib/steps';
import { useStore } from '../state/store';
import { Counts } from './Counts';
import { GroupingControl } from './GroupingControl';

interface Stats {
  files: number;
  additions: number;
  deletions: number;
}

// Real per-step totals come from the step's own diff (summed per-capture
// stats would double count files touched in several captures).
const MAX_STATS_CACHE = 256;
const statsCache = new Map<string, Stats | Promise<void>>();

function useStepStats(step: Step): Stats {
  const single = step.captures.length === 1 ? step.captures[0] : null;
  // Commits, not numbers: numbering restarts with each session.
  const key = `${step.captures[0].commit}..${step.captures[step.captures.length - 1].commit}`;
  const [, bump] = useState(0);
  const cached = single ? undefined : statsCache.get(key);
  useEffect(() => {
    if (single) return;
    let cancelled = false;
    const notify = () => {
      if (!cancelled) bump((n) => n + 1);
    };
    const existing = statsCache.get(key);
    if (existing) {
      if (existing instanceof Promise) void existing.then(notify);
      return () => {
        cancelled = true;
      };
    }
    if (statsCache.size >= MAX_STATS_CACHE) statsCache.clear();
    const p = getApi()
      .then((api) =>
        api.getRangeStat
          ? api.getRangeStat(step.fromN, step.toN)
          : api.getDiff({ kind: 'range', from: step.fromN, to: step.toN }).then((d) => ({
              files: d.files.length,
              additions: d.total_additions,
              deletions: d.total_deletions,
            })),
      )
      .then((stats) => {
        statsCache.set(key, stats);
      })
      .catch(() => {
        statsCache.delete(key);
      });
    statsCache.set(key, p);
    void p.then(notify);
    return () => {
      cancelled = true;
    };
  }, [single, key, step.fromN, step.toN]);
  if (single) return { files: single.files_changed, additions: single.additions, deletions: single.deletions };
  if (cached && !(cached instanceof Promise)) return cached;
  // Until the diff arrives: an estimate from the captures.
  return step.captures.reduce(
    (acc, c) => ({ files: Math.max(acc.files, c.files_changed), additions: acc.additions + c.additions, deletions: acc.deletions + c.deletions }),
    { files: 0, additions: 0, deletions: 0 },
  );
}

/** Review steps, newest first. Click opens a step; shift-click opens "since this step". */
export function StepTimeline() {
  const steps = useStore((s) => s.steps);
  const snapshots = useStore((s) => s.snapshots);
  const newSession = useStore((s) => s.newSession);
  const checkpoint = useStore((s) => s.checkpoint);
  const repo = useStore((s) => s.repo);
  const [, tick] = useState(0);

  // Keep "2m ago" and "in progress" fresh.
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, []);

  const baseline = snapshots.find((s) => s.n === 0);
  const ordered = steps.slice().reverse();

  return (
    <section className="flex max-h-[50%] min-h-[140px] flex-col border-t border-border">
      <div className="flex items-center gap-1 px-3.5 pb-1 pt-2.5">
        <span className="flex-1 text-[11.5px] font-medium uppercase tracking-wide text-muted">Edit groups</span>
        <GroupingControl />
        <IconButton title="Close the current step now" disabled={!repo} onClick={() => void checkpoint()}>
          <Camera size={14} />
        </IconButton>
        <IconButton title="New session (forget steps, start from the current state)" disabled={!repo} onClick={() => void newSession()}>
          <RotateCcw size={14} />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {steps.length === 0 && (
          <div className="px-2 py-1.5 text-[12.5px] leading-snug text-muted">
            Edits are grouped into steps automatically: a pause in the edits, or an agent checkpoint, starts a new one.
          </div>
        )}
        {ordered.map((st) => (
          <StepRow key={`${st.fromN}-${st.toN}`} step={st} latest={st.index === steps.length} />
        ))}
        {baseline && (
          <SinceStart createdAt={baseline.created_at} />
        )}
      </div>
    </section>
  );
}

function StepRow({ step, latest }: { step: Step; latest: boolean }) {
  const mode = useStore((s) => s.mode);
  const gapMs = useStore((s) => s.gapMs);
  const approvals = useStore((s) => s.approvals);
  const openStep = useStore((s) => s.openStep);
  const setMode = useStore((s) => s.setMode);
  const stats = useStepStats(step);
  const approval = stepApproval(step, approvals);
  const active = mode.kind === 'range' && mode.from === step.fromN && mode.to === step.toN;
  const since = mode.kind === 'since' && mode.n === step.fromN;
  const inProgress = latest && !step.label && Date.now() - step.endAt < gapMs;
  const ran = step.endAt - step.startAt;

  return (
    <button
      onClick={(e) => void (e.shiftKey ? setMode({ kind: 'since', n: step.fromN }) : openStep(step))}
      title={`Click: step ${step.index}. Shift-click: everything since step ${step.index} started.`}
      className={`flex w-full items-center gap-2 rounded-md px-2 py-[5px] text-left transition-colors ${
        active || since ? 'bg-surface' : 'hover:bg-hover'
      } ${approval === 'approved' && !active ? 'opacity-55' : ''}`}
    >
      <ApprovalMark approval={approval} checkpoint={!!step.label} inProgress={inProgress} />
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className="flex items-baseline gap-1.5 text-[13px]">
          <span className="font-medium text-text">Step {step.index}</span>
          <span className="text-[12px] text-muted">{inProgress ? 'in progress' : timeAgo(step.endAt)}</span>
          {since && <span className="rounded-full bg-chip px-1.5 text-[10.5px] text-text">since</span>}
        </span>
        <span className="truncate text-[11.5px] text-muted">
          {plural(stats.files, 'file')}
          {ran >= 30_000 ? ` · ran ${formatDuration(ran)}` : ''}
          {step.label ? ` · ${step.label}` : ''}
        </span>
      </span>
      <Counts add={stats.additions} del={stats.deletions} className="text-[11.5px]" />
    </button>
  );
}

function ApprovalMark({ approval, checkpoint, inProgress }: { approval: ReturnType<typeof stepApproval>; checkpoint: boolean; inProgress: boolean }) {
  if (approval === 'approved') {
    return (
      <span className="flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-full bg-add text-bg" title="Approved">
        <Check size={10} strokeWidth={3.5} />
      </span>
    );
  }
  if (approval === 'partial') {
    return (
      <span
        className="h-[15px] w-[15px] shrink-0 rounded-full border-[1.5px] border-add"
        style={{ background: 'linear-gradient(90deg, var(--add-accent) 50%, transparent 50%)' }}
        title="Partly approved (steps were regrouped)"
      />
    );
  }
  if (inProgress) return <CircleDashed size={15} className="shrink-0 animate-spin text-muted [animation-duration:3s]" />;
  if (checkpoint) return <Flag size={14} className="shrink-0 text-add" />;
  return <span className="h-[15px] w-[15px] shrink-0 rounded-full border-[1.5px] border-input-focus" title="Not reviewed" />;
}

function SinceStart({ createdAt }: { createdAt: number }) {
  const mode = useStore((s) => s.mode);
  const setMode = useStore((s) => s.setMode);
  return (
    <button
      onClick={() => void setMode({ kind: 'since', n: 0 })}
      title="Everything since the session started"
      className={`mt-0.5 flex w-full items-center gap-2 rounded-md px-2 py-[5px] text-left text-[12.5px] text-muted transition-colors hover:bg-hover hover:text-text ${
        mode.kind === 'since' && mode.n === 0 ? 'bg-surface text-text' : ''
      }`}
    >
      <span className="w-[15px]" />
      Session start · {timeAgo(createdAt)}
    </button>
  );
}

function IconButton({ title, onClick, disabled, children }: { title: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button title={title} onClick={onClick} disabled={disabled} className="rounded-md p-1 text-muted transition-colors hover:bg-surface hover:text-text disabled:opacity-40">
      {children}
    </button>
  );
}
