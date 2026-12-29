import { Check, ChevronDown, CircleCheck, GitBranch, GitCommitHorizontal, History, Layers, Pencil } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { modeKey, type DiffMode } from '../api/tauri';
import { timeAgo, plural } from '../lib/format';
import { lastApprovedN, stepApproval } from '../lib/steps';
import { useStore } from '../state/store';
import { Counts } from './Counts';

export function ModePill() {
  const summary = useStore((s) => s.summary);
  const repo = useStore((s) => s.repo);
  const label = useStore((s) => {
    void s.mode;
    void s.steps;
    return s.viewLabel();
  });
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        disabled={!repo}
        className="flex h-8 items-center gap-2 rounded-full bg-surface pl-3.5 pr-3 text-[13px] text-text transition-colors hover:bg-surface-hover disabled:opacity-50"
      >
        <span className="font-medium">{label}</span>
        <ChevronDown size={14} className={`text-muted transition-transform ${open ? 'rotate-180' : ''}`} />
        {summary && <Counts add={summary.total_additions} del={summary.total_deletions} />}
      </button>

      {open && <ModeMenu onClose={() => setOpen(false)} />}
    </div>
  );
}

/** Dropdown contents, mounted only while open so closed renders subscribe to nothing. */
function ModeMenu({ onClose }: { onClose: () => void }) {
  const mode = useStore((s) => s.mode);
  const repo = useStore((s) => s.repo);
  const snapshots = useStore((s) => s.snapshots);
  const steps = useStore((s) => s.steps);
  const approvals = useStore((s) => s.approvals);
  const setMode = useStore((s) => s.setMode);
  const defaultBranch = useStore((s) => s.defaultBranch());
  const updateSettings = useStore((s) => s.updateSettings);
  const [branchesOpen, setBranchesOpen] = useState(false);
  const [branchQuery, setBranchQuery] = useState('');

  const pick = (m: DiffMode) => {
    onClose();
    setBranchesOpen(false);
    void setMode(m);
  };
  const current = modeKey(mode);
  const ordered = steps.slice().reverse();
  const approvedUpTo = lastApprovedN(snapshots, approvals);
  const branchName = mode.kind === 'branch' ? mode.name : defaultBranch ?? 'master';
  const pickBranch = (b: string) => {
    pick({ kind: 'branch', name: b });
    setBranchQuery('');
    // The chosen branch becomes the default for next time.
    void updateSettings({ base_branch: b });
  };
  const branches = (repo?.branches ?? []).filter((b) => b.toLowerCase().includes(branchQuery.trim().toLowerCase()));

  return (
        <div className="popover absolute left-0 top-10 z-50 w-[340px] rounded-[10px] bg-popover p-1.5 text-[13px]">
          <Item icon={<Pencil size={14} />} label="Uncommitted" hint="HEAD → working tree" kbd="1" active={current === 'uncommitted'} onClick={() => pick({ kind: 'uncommitted' })} />
          <Item icon={<Layers size={14} />} label="Staged" hint="HEAD → index" kbd="2" active={current === 'staged'} onClick={() => pick({ kind: 'staged' })} />
          <Item
            icon={<GitBranch size={14} />}
            label="Branch"
            hint="vs merge-base"
            kbd="3"
            active={mode.kind === 'branch'}
            onClick={() => pick({ kind: 'branch', name: branchName })}
            trailing={
              <span
                role="button"
                title="Choose the branch to compare against"
                onClick={(e) => {
                  e.stopPropagation();
                  setBranchesOpen((b) => !b);
                }}
                className={`flex max-w-[150px] items-center gap-1 rounded-md border border-input-border px-1.5 py-0.5 text-[12px] transition-colors hover:border-input-focus hover:text-text ${
                  branchesOpen ? 'border-input-focus text-text' : 'text-muted'
                }`}
              >
                <span className="truncate">{branchName}</span>
                <ChevronDown size={12} className={`shrink-0 transition-transform ${branchesOpen ? 'rotate-180' : ''}`} />
              </span>
            }
          />
          {branchesOpen && (
            <div className="mx-1 mb-1 rounded-lg border border-border p-1">
              {(repo?.branches.length ?? 0) > 8 && (
                <input
                  autoFocus
                  value={branchQuery}
                  onChange={(e) => setBranchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter' && branches[0]) pickBranch(branches[0]);
                    if (e.key === 'Escape') setBranchesOpen(false);
                  }}
                  placeholder="Find a branch"
                  className="mb-1 h-7 w-full rounded-md bg-surface px-2 text-[12.5px] text-text outline-none placeholder:text-muted"
                />
              )}
              <div className="max-h-52 overflow-y-auto">
                {branches.map((b) => (
                  <button
                    key={b}
                    onClick={() => pickBranch(b)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] text-muted hover:bg-surface hover:text-text"
                  >
                    <span className="flex-1 truncate">{b}</span>
                    {b === repo?.branch && <span className="text-[11px]">current</span>}
                    {b === branchName && <Check size={13} />}
                  </button>
                ))}
                {branches.length === 0 && <div className="px-2 py-1 text-[12.5px] text-muted">No matching branch</div>}
              </div>
            </div>
          )}

          {steps.length > 0 && (
            <Item
              icon={<History size={14} />}
              label="Since last approved"
              hint={approvedUpTo === 0 ? 'nothing approved yet: whole session' : 'everything not yet reviewed'}
              active={current === `since:${approvedUpTo}`}
              onClick={() => pick({ kind: 'since', n: approvedUpTo })}
            />
          )}

          <div className="mx-2 my-1.5 flex items-center justify-between text-[11.5px] font-medium uppercase tracking-wide text-muted">
            <span>Edit groups</span>
            {steps.length > 0 && <span className="normal-case tracking-normal">{plural(steps.length, 'step')}</span>}
          </div>
          {steps.length === 0 && <div className="px-2.5 pb-2 text-[12.5px] text-muted">No steps yet. Each burst of agent edits becomes a step.</div>}
          <div className="max-h-72 overflow-y-auto">
            {ordered.map((st, i) => {
              const approved = stepApproval(st, approvals) === 'approved';
              return (
                <Item
                  key={`${st.fromN}-${st.toN}`}
                  icon={approved ? <CircleCheck size={14} className="text-add" /> : <GitCommitHorizontal size={14} />}
                  label={`Step ${st.index}`}
                  hint={`${timeAgo(st.endAt)}${st.label ? ` · ${st.label}` : ''}`}
                  kbd={i === 0 ? '4' : undefined}
                  active={current === `range:${st.fromN}-${st.toN}`}
                  onClick={() => pick({ kind: 'range', from: st.fromN, to: st.toN })}
                />
              );
            })}
          </div>
        </div>
  );
}

function Item(props: { icon: ReactNode; label: string; hint?: string; kbd?: string; active?: boolean; onClick: () => void; trailing?: ReactNode }) {
  return (
    <button
      onClick={props.onClick}
      className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left transition-colors ${
        props.active ? 'bg-surface text-text' : 'text-text hover:bg-popover-hover'
      }`}
    >
      <span className="text-muted">{props.icon}</span>
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="shrink-0">{props.label}</span>
        {props.hint && <span className="truncate text-[12px] text-muted">{props.hint}</span>}
      </span>
      {props.trailing}
      {props.kbd && <kbd className="rounded bg-chip px-1.5 font-sans text-[11px] text-muted">{props.kbd}</kbd>}
    </button>
  );
}
