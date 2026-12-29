import { X } from 'lucide-react';
import { useEffect } from 'react';
import { APP_VERSION } from '../lib/about';

export function AboutDialog({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={onClose}>
      <div
        className="popover relative w-[340px] rounded-2xl border border-card-border bg-popover px-7 pb-6 pt-7 text-center"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <button onClick={onClose} title="Close (Esc)" className="absolute right-3 top-3 rounded-md p-1 text-muted transition-colors hover:bg-surface hover:text-text">
          <X size={15} />
        </button>
        <img src="/icon.svg" alt="" className="mx-auto mb-3 size-16" />
        <div className="text-[17px] font-semibold text-text">EasyDiff</div>
        <div className="mt-0.5 text-[12.5px] tabular-nums text-muted">Version {APP_VERSION}</div>
        <p className="mt-3 text-[13px] leading-relaxed text-muted">Review edits in your local repository, step by step, and copy your comments as Markdown.</p>
      </div>
    </div>
  );
}
