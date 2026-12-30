import { Check, FolderOpen, Info, MessageSquare, Moon, Settings2, Sun } from 'lucide-react';
import { useState } from 'react';
import { shortcut } from '../lib/platform';
import { AboutDialog } from './AboutDialog';
import { stepApproval } from '../lib/steps';
import { useStore } from '../state/store';
import { ModePill } from './ModePill';

export function TopBar({ commentCount, onToggleReview, reviewOpen }: { commentCount: number; onToggleReview: () => void; reviewOpen: boolean }) {
  const repo = useStore((s) => s.repo);
  const openRepo = useStore((s) => s.openRepo);
  const fullPath = useStore((s) => s.settings.show_full_path);
  const theme = useStore((s) => s.settings.theme);
  const updateSettings = useStore((s) => s.updateSettings);
  const openSettings = useStore((s) => s.openSettings);
  const [aboutOpen, setAboutOpen] = useState(false);

  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-3">
      <ModePill />
      <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5 text-[13px] text-muted">
        {repo ? (
          <button
            onClick={() => void updateSettings({ show_full_path: !fullPath })}
            title={fullPath ? 'Show the repository name' : `Show the full path (${repo.root})`}
            className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 transition-colors hover:bg-surface"
          >
            {/* Full paths truncate from the left so the repo folder stays visible. */}
            <span className={`truncate font-medium text-text ${fullPath ? '[direction:rtl]' : ''}`}>
              <span dir="ltr">{fullPath ? repo.root : repo.name}</span>
            </span>
            <span>·</span>
            <span className="truncate">{repo.branch}</span>
          </button>
        ) : (
          <span>No repository</span>
        )}
        <button onClick={() => openRepo()} title="Open another repository" className="rounded-md p-1 transition-colors hover:bg-surface hover:text-text">
          <FolderOpen size={14} />
        </button>
      </div>
      <IconButton title={theme === 'dark' ? 'Light mode' : 'Dark mode'} onClick={() => void updateSettings({ theme: theme === 'dark' ? 'light' : 'dark' })}>
        {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
      </IconButton>
      <IconButton title={`Settings (${shortcut('⌘,')})`} onClick={() => openSettings(true)}>
        <Settings2 size={15} />
      </IconButton>
      <IconButton title="About EasyDiff" onClick={() => setAboutOpen(true)}>
        <Info size={15} />
      </IconButton>
      {aboutOpen && <AboutDialog onClose={() => setAboutOpen(false)} />}
      <ApproveButton />
      <button
        onClick={onToggleReview}
        title="Toggle review panel (r)"
        className={`flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] transition-colors ${
          reviewOpen ? 'bg-text text-bg' : 'bg-surface text-text hover:bg-surface-hover'
        }`}
      >
        <MessageSquare size={14} />
        Review
        {commentCount > 0 && (
          <span className={`rounded-full px-1.5 text-[11.5px] font-semibold tabular-nums ${reviewOpen ? 'bg-bg/15' : 'bg-chip'}`}>
            {commentCount}
          </span>
        )}
      </button>
    </header>
  );
}

/** Shown while a step is open: marks it reviewed and moves on to the next one. */
function ApproveButton() {
  const step = useStore((s) => {
    void s.mode;
    void s.steps;
    return s.currentStep();
  });
  const approvals = useStore((s) => s.approvals);
  const setApproved = useStore((s) => s.setApproved);
  if (!step) return null;
  const approved = stepApproval(step, approvals) === 'approved';
  return (
    <button
      onClick={() => void setApproved(step, !approved)}
      title={approved ? 'Mark as not reviewed (a)' : 'Approve this step and open the next one (a)'}
      className={`flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium transition-colors ${
        approved ? 'bg-add-row text-add hover:brightness-95' : 'bg-add text-bg hover:brightness-110'
      }`}
    >
      <Check size={14} strokeWidth={2.5} />
      {approved ? `Step ${step.index} approved` : `Approve step ${step.index}`}
    </button>
  );
}

function IconButton({ title, onClick, children }: { title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} title={title} className="flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface hover:text-text">
      {children}
    </button>
  );
}
