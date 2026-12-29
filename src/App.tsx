import { lazy, Suspense, useEffect, useMemo } from 'react';
import { StepTimeline } from './components/StepTimeline';
import { useAnchoredComments, useCommentDecorations } from './components/CommentBox';
import { DiffStream } from './components/DiffStream';
import { FileSidebar } from './components/FileSidebar';
import { ReviewPanel } from './components/ReviewPanel';
import { TopBar } from './components/TopBar';
import { DiffsProvider } from './lib/diffs';
import { installKeys } from './lib/keys';
import { useStore } from './state/store';

// Load the settings editor on demand.
const SettingsEditor = lazy(() => import('./components/SettingsEditor').then((m) => ({ default: m.SettingsEditor })));

export default function App() {
  const init = useStore((s) => s.init);
  const toast = useStore((s) => s.toast);
  const reviewOpen = useStore((s) => s.reviewOpen);
  const toggleReview = useStore((s) => s.toggleReview);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const reloadSettings = useStore((s) => s.reloadSettings);
  const refreshRepo = useStore((s) => s.refreshRepo);
  const anchored = useAnchoredComments();
  const decorations = useCommentDecorations(anchored);

  useEffect(() => {
    void init();
    return installKeys();
  }, [init]);

  // Pick up edits made to settings.json in another editor, and branch switches.
  useEffect(() => {
    const onFocus = () => {
      void reloadSettings();
      void refreshRepo();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [reloadSettings, refreshRepo]);

  const { counts, total } = useMemo(() => {
    const counts: Record<string, number> = {};
    let total = 0;
    for (const [path, list] of anchored) {
      counts[path] = list.length;
      total += list.length;
    }
    return { counts, total };
  }, [anchored]);

  return (
    <DiffsProvider>
      <div className="flex h-full flex-col">
        <TopBar commentCount={total} reviewOpen={reviewOpen} onToggleReview={() => toggleReview()} />
        <div className="flex min-h-0 flex-1">
          <FileSidebar commentCounts={counts} footer={<StepTimeline />} />
          <DiffStream decorations={decorations} />
          {reviewOpen && <ReviewPanel anchored={anchored} />}
        </div>
      </div>
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsEditor />
        </Suspense>
      )}
      {toast && (
        <div key={toast.seq} className="toast popover fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full bg-popover px-4 py-2 text-[13px] text-text">
          {toast.text}
        </div>
      )}
    </DiffsProvider>
  );
}
