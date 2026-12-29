// Keyboard shortcuts:
// n / p     next / previous file
// x         collapse / expand the current file
// r         toggle the review panel
// ⌘⇧C       copy review
// ⌘,        settings
// ⌘F        search the changes
// 1–4       Uncommitted, Staged, Branch, Latest step
// a         approve / unapprove the open step
// [ / ]     previous / next step

import { stepApproval } from './steps';
import { useStore } from '../state/store';

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  // Events from inside a diff's shadow DOM are retargeted to its host.
  const el = (e.composedPath()[0] as HTMLElement | undefined) ?? t;
  return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
}

function moveFile(delta: number) {
  const s = useStore.getState();
  const files = s.visibleFiles();
  if (!files.length) return;
  const i = files.findIndex((f) => f.path === s.activePath);
  const next = files[Math.max(0, Math.min(files.length - 1, (i < 0 ? -1 : i) + delta))];
  s.scrollTo(next.path);
}

export function installKeys(): () => void {
  const onKey = (e: KeyboardEvent) => {
    const s = useStore.getState();
    const mod = e.metaKey || e.ctrlKey;

    if (mod && e.key === ',') {
      e.preventDefault();
      s.openSettings(true);
      return;
    }
    if (s.settingsOpen) return;
    if (mod && e.key.toLowerCase() === 'f' && !e.shiftKey) {
      e.preventDefault();
      const input = document.getElementById('content-search') as HTMLInputElement | null;
      input?.focus();
      input?.select();
      return;
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      void s.copyReview();
      return;
    }
    if (mod || e.altKey || isTyping(e)) return;

    switch (e.key) {
      case 'n':
      case 'j':
        moveFile(1);
        break;
      case 'p':
      case 'k':
        moveFile(-1);
        break;
      case 'x': {
        const path = s.activePath ?? s.visibleFiles()[0]?.path;
        if (path) {
          s.toggleCollapsed(path);
          s.scrollTo(path);
        }
        break;
      }
      case 'r':
        s.toggleReview();
        break;
      case '1':
        void s.setMode({ kind: 'uncommitted' });
        break;
      case '2':
        void s.setMode({ kind: 'staged' });
        break;
      case '3': {
        const name = s.mode.kind === 'branch' ? s.mode.name : s.defaultBranch();
        if (name) void s.setMode({ kind: 'branch', name });
        break;
      }
      case '4': {
        const last = s.steps[s.steps.length - 1];
        if (last) void s.openStep(last);
        else s.showToast('No steps yet');
        break;
      }
      case 'a': {
        const st = s.currentStep();
        if (!st) {
          s.showToast('Open a step to approve it');
          break;
        }
        void s.setApproved(st, stepApproval(st, s.approvals) !== 'approved');
        break;
      }
      case '[':
      case ']': {
        if (!s.steps.length) break;
        const cur = s.currentStep();
        const i = cur ? cur.index - 1 : s.steps.length;
        const next = s.steps[Math.max(0, Math.min(s.steps.length - 1, i + (e.key === ']' ? 1 : -1)))];
        void s.openStep(next);
        break;
      }
      case 'Escape':
        if (s.draft) s.cancelDraft();
        break;
      default:
        return;
    }
    e.preventDefault();
  };
  window.addEventListener('keydown', onKey);
  return () => window.removeEventListener('keydown', onKey);
}
