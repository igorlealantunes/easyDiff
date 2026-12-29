import { ChevronRight, Folder, FolderOpen, List, ListTree, Search } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import type { FileEntry, FileStatus } from '../api/tauri';
import { splitPath } from '../lib/format';
import { buildTree, type TreeDir } from '../lib/tree';
import { useStore, useVisibleFiles } from '../state/store';
import { ResizeHandle, usePanelWidth } from './ResizeHandle';

export const STATUS_COLOR: Record<FileStatus, string> = {
  added: 'var(--add-accent)',
  deleted: 'var(--del-accent)',
  modified: 'var(--warn)',
  renamed: '#a98bff',
  copied: '#a98bff',
  typechange: 'var(--text-muted)',
};

export function FileSidebar({ commentCounts, footer }: { commentCounts: Record<string, number>; footer?: ReactNode }) {
  const summary = useStore((s) => s.summary);
  const filter = useStore((s) => s.filter);
  const setFilter = useStore((s) => s.setFilter);
  const view = useStore((s) => s.settings.file_view);
  const updateSettings = useStore((s) => s.updateSettings);
  const files = useVisibleFiles();
  const panel = usePanelWidth('files', 280, 200, 560);

  return (
    <aside style={{ width: panel.width }} className="relative flex shrink-0 flex-col border-r border-border">
      <ResizeHandle edge="right" width={panel.width} onResize={panel.setWidth} onReset={panel.reset} />
      <div className="p-2.5">
        <label className="flex h-8 items-center gap-2 rounded-lg bg-surface px-2.5 text-muted">
          <Search size={14} />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && (e.currentTarget.blur(), setFilter(''))}
            placeholder="Filter files"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-text outline-none placeholder:text-muted"
          />
        </label>
      </div>
      <div className="flex items-center gap-1 px-3.5 pb-1.5 text-[11.5px] font-medium uppercase tracking-wide text-muted">
        <span className="flex-1">Files</span>
        <span className="mr-1 tabular-nums">{summary ? files.length : ''}</span>
        <ViewButton active={view === 'list'} title="List view" onClick={() => void updateSettings({ file_view: 'list' })}>
          <List size={13} />
        </ViewButton>
        <ViewButton active={view === 'tree'} title="Tree view" onClick={() => void updateSettings({ file_view: 'tree' })}>
          <ListTree size={13} />
        </ViewButton>
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {view === 'tree' ? <TreeView files={files} commentCounts={commentCounts} /> : files.map((f) => <ListRow key={f.path} f={f} comments={commentCounts[f.path] ?? 0} />)}
        {summary && files.length === 0 && (
          <div className="px-2 py-3 text-[13px] text-muted">{summary.files.length ? 'No files match.' : 'No changes.'}</div>
        )}
      </nav>
      {footer}
    </aside>
  );
}

function ViewButton({ active, title, onClick, children }: { active: boolean; title: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={`rounded p-0.5 transition-colors ${active ? 'bg-surface text-text' : 'text-muted hover:text-text'}`}
    >
      {children}
    </button>
  );
}

function Counts({ f }: { f: FileEntry }) {
  return (
    <span className="shrink-0 font-mono text-[11.5px] tabular-nums">
      {f.additions > 0 && <span className="text-add">+{f.additions}</span>}
      {f.additions > 0 && f.deletions > 0 && ' '}
      {f.deletions > 0 && <span className="text-del-count">-{f.deletions}</span>}
    </span>
  );
}

function CommentBadge({ n }: { n: number }) {
  return n > 0 ? <span className="rounded-full bg-chip px-1.5 text-[11px] tabular-nums text-text">{n}</span> : null;
}

function ListRow({ f, comments }: { f: FileEntry; comments: number }) {
  const active = useStore((s) => s.activePath === f.path);
  const scrollTo = useStore((s) => s.scrollTo);
  const { dir, name } = splitPath(f.path);
  return (
    <button
      onClick={() => scrollTo(f.path)}
      title={f.old_path ? `${f.old_path} → ${f.path}` : f.path}
      className={`group flex w-full items-center gap-2 rounded-md px-2 py-[5px] text-left transition-colors ${active ? 'bg-surface' : 'hover:bg-hover'}`}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: STATUS_COLOR[f.status] }} />
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className={`truncate text-[13px] ${f.status === 'deleted' ? 'text-muted line-through' : 'text-text'}`}>{name}</span>
        {dir && (
          // rtl + an ltr inner span: the ellipsis goes on the left, the text keeps its order.
          <span className="truncate text-left text-[11.5px] text-muted [direction:rtl]">
            <span dir="ltr">{dir.slice(0, -1)}</span>
          </span>
        )}
      </span>
      <CommentBadge n={comments} />
      <Counts f={f} />
    </button>
  );
}

function TreeView({ files, commentCounts }: { files: FileEntry[]; commentCounts: Record<string, number> }) {
  const tree = useMemo(() => buildTree(files), [files]);
  // Folders are open unless closed; the state survives filtering.
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const toggle = (path: string) => setClosed((c) => ({ ...c, [path]: !c[path] }));
  return <DirChildren dir={tree} depth={0} closed={closed} toggle={toggle} commentCounts={commentCounts} />;
}

function DirChildren(props: { dir: TreeDir<FileEntry>; depth: number; closed: Record<string, boolean>; toggle: (p: string) => void; commentCounts: Record<string, number> }) {
  const { dir, depth, closed, toggle, commentCounts } = props;
  const pad = 8 + depth * 14;
  return (
    <>
      {dir.dirs.map((d) => {
        const open = !closed[d.path];
        return (
          <div key={d.path}>
            <button
              onClick={() => toggle(d.path)}
              title={d.path}
              style={{ paddingLeft: pad }}
              className="flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-[13px] text-muted transition-colors hover:bg-hover hover:text-text"
            >
              <ChevronRight size={13} className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
              {open ? <FolderOpen size={13} className="shrink-0" /> : <Folder size={13} className="shrink-0" />}
              <span className="min-w-0 flex-1 truncate">{d.name}</span>
              {!open && <span className="text-[11px] tabular-nums">{d.fileCount}</span>}
            </button>
            {open && <DirChildren {...props} dir={d} depth={depth + 1} />}
          </div>
        );
      })}
      {dir.files.map((f) => (
        <TreeFile key={f.path} f={f} pad={pad + 19} comments={commentCounts[f.path] ?? 0} />
      ))}
    </>
  );
}

function TreeFile({ f, pad, comments }: { f: FileEntry; pad: number; comments: number }) {
  const active = useStore((s) => s.activePath === f.path);
  const scrollTo = useStore((s) => s.scrollTo);
  const { name } = splitPath(f.path);
  return (
    <button
      onClick={() => scrollTo(f.path)}
      title={f.old_path ? `${f.old_path} → ${f.path}` : f.path}
      style={{ paddingLeft: pad }}
      className={`flex h-7 w-full items-center gap-2 rounded-md pr-2 text-left transition-colors ${active ? 'bg-surface' : 'hover:bg-hover'}`}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: STATUS_COLOR[f.status] }} />
      <span className={`min-w-0 flex-1 truncate text-[13px] ${f.status === 'deleted' ? 'text-muted line-through' : 'text-text'}`}>{name}</span>
      <CommentBadge n={comments} />
      <Counts f={f} />
    </button>
  );
}
