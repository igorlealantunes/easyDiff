import { ChevronRight, Copy, File as FileIcon, MessageSquare, MoreHorizontal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FileEntry } from '../api/tauri';
import { getApi } from '../api/tauri';
import { splitPath } from '../lib/format';
import { useStore } from '../state/store';
import { STATUS_COLOR } from './FileSidebar';

export const HEADER_HEIGHT = 40;

export function FileHeader({ file, collapsed, commentCount, onToggle }: { file: FileEntry; collapsed: boolean; commentCount: number; onToggle: () => void }) {
  const { dir, name } = splitPath(file.path);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const showToast = useStore((s) => s.showToast);
  const startDraft = useStore((s) => s.startDraft);

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => !menuRef.current?.contains(e.target as Node) && setMenu(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [menu]);

  const copyPath = async () => {
    setMenu(false);
    await (await getApi()).writeClipboard(file.path);
    showToast('Path copied');
  };

  return (
    <div
      className="sticky top-0 z-20 flex items-center gap-2 border-b border-border bg-bg px-3"
      style={{ height: HEADER_HEIGHT }}
    >
      <button onClick={onToggle} title="Collapse / expand (x)" className="flex min-w-0 flex-1 items-center gap-2 text-left">
        <ChevronRight size={15} className={`shrink-0 text-muted transition-transform ${collapsed ? '' : 'rotate-90'}`} />
        <FileIcon size={15} className="shrink-0" style={{ color: STATUS_COLOR[file.status] }} />
        <span className="min-w-0 truncate text-[14px]">
          {file.old_path && <span className="text-muted">{file.old_path} → </span>}
          <span className="text-muted">{dir}</span>
          <span className="font-medium text-text">{name}</span>
        </span>
        <span className="shrink-0 font-mono text-[12.5px] tabular-nums">
          <span className="text-add">+{file.additions}</span> <span className="text-del-count">-{file.deletions}</span>
        </span>
        {file.status !== 'modified' && (
          <span className="shrink-0 rounded-full border border-border px-1.5 text-[11px] capitalize text-muted">{file.status}</span>
        )}
      </button>
      <button
        onClick={() => startDraft({ path: file.path, side: 'new', start: 0, end: 0 })}
        title="Comment on the whole file"
        className={`flex items-center gap-1 rounded-md p-1 text-[12px] tabular-nums transition-colors hover:bg-surface hover:text-text ${commentCount ? 'text-text' : 'text-muted'}`}
      >
        <MessageSquare size={14} />
        {commentCount > 0 && commentCount}
      </button>
      <div ref={menuRef} className="relative">
        <button onClick={() => setMenu((m) => !m)} className="rounded-md p-1 text-muted transition-colors hover:bg-surface hover:text-text">
          <MoreHorizontal size={16} />
        </button>
        {menu && (
          <div className="popover absolute right-0 top-8 z-30 w-40 rounded-lg bg-popover p-1 text-[13px]">
            <button onClick={copyPath} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-surface">
              <Copy size={13} /> Copy path
            </button>
            <button onClick={() => (setMenu(false), onToggle())} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-surface">
              <ChevronRight size={13} /> {collapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
