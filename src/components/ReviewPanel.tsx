import { ClipboardCopy, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { isOverallComment, type Anchored } from '../lib/anchors';
import { splitPath } from '../lib/format';
import { shortcut } from '../lib/platform';
import { useStore } from '../state/store';
import { MicButton } from './MicButton';
import { ResizeHandle, usePanelWidth } from './ResizeHandle';

/** Right drawer: every comment in the current view, grouped by file in diff order. */
export function ReviewPanel({ anchored }: { anchored: Map<string, Anchored[]> }) {
  const summary = useStore((s) => s.summary);
  const toggleReview = useStore((s) => s.toggleReview);
  const copyReview = useStore((s) => s.copyReview);
  const clearComments = useStore((s) => s.clearComments);
  const deleteComment = useStore((s) => s.deleteComment);
  const scrollTo = useStore((s) => s.scrollTo);
  const collapsed = useStore((s) => s.collapsed);
  const toggleCollapsed = useStore((s) => s.toggleCollapsed);
  const [confirmClear, setConfirmClear] = useState(false);
  const confirmTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hasOverall = useStore((s) => s.comments.some(isOverallComment));

  useEffect(() => () => clearTimeout(confirmTimer.current), []);

  const { order, files, total } = useMemo(() => {
    const order = new Map(summary?.files.map((f, i) => [f.path, i]) ?? []);
    const files = [...anchored.keys()].sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9) || a.localeCompare(b));
    let total = 0;
    for (const l of anchored.values()) total += l.length;
    return { order, files, total };
  }, [summary, anchored]);
  const panel = usePanelWidth('review', 340, 260, 720);

  const jump = (a: Anchored) => {
    if (collapsed[a.comment.path]) toggleCollapsed(a.comment.path);
    if (a.start === 0) scrollTo(a.comment.path);
    else scrollTo(a.comment.path, a.start, a.comment.side);
  };

  return (
    <aside style={{ width: panel.width }} className="relative flex shrink-0 flex-col border-l border-border">
      <ResizeHandle edge="left" width={panel.width} onResize={panel.setWidth} onReset={panel.reset} />
      <div className="flex h-11 items-center gap-2 border-b border-border px-3.5">
        <span className="flex-1 text-[13px] font-medium">
          Review <span className="text-muted">· {total}</span>
        </span>
        <button title="Close (r)" onClick={() => toggleReview(false)} className="rounded-md p-1 text-muted transition-colors hover:bg-surface hover:text-text">
          <X size={15} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {total === 0 && (
          <div className="px-2 py-3 text-[13px] leading-relaxed text-muted">
            No comments yet. Hover a line and click <span className="rounded bg-text px-1 font-semibold text-bg">+</span>, or drag across line numbers to comment on a range.
          </div>
        )}
        {files.map((path) => {
          const { dir, name } = splitPath(path);
          const inDiff = order.has(path);
          return (
            <div key={path} className="mb-3">
              <div className="truncate px-2 pb-1 text-[12.5px]" title={path}>
                <span className="text-muted">{dir}</span>
                <span className="text-text">{name}</span>
                {!inDiff && <span className="ml-1.5 text-[11px] text-muted">(not in this diff)</span>}
              </div>
              {anchored.get(path)!.map((a) => (
                <div key={a.comment.id} className="group relative mb-1">
                <button
                  onClick={() => jump(a)}
                  disabled={!inDiff}
                  className="flex w-full flex-col gap-0.5 rounded-lg py-1.5 pl-2 pr-7 text-left transition-colors hover:bg-hover disabled:cursor-default"
                >
                  <span className="flex items-center gap-1.5 text-[11.5px] text-muted">
                    {a.start === 0 ? 'Whole file' : `${a.start === a.end ? `Line ${a.start}` : `Lines ${a.start}-${a.end}`} · ${a.comment.side}`}
                    {a.outdated && <span className="text-warn">· outdated</span>}
                  </span>
                  <span className="line-clamp-3 whitespace-pre-wrap break-words text-[13px] leading-snug text-text">{a.comment.body}</span>
                </button>
                <button
                  title="Delete comment"
                  aria-label="Delete comment"
                  onClick={() => void deleteComment(a.comment.id)}
                  className="absolute right-1 top-1 rounded-md p-1 text-muted opacity-0 transition-opacity hover:bg-surface-hover hover:text-text focus-visible:opacity-100 group-hover:opacity-100"
                >
                  <X size={12} />
                </button>
                </div>
              ))}
            </div>
          );
        })}
      </div>

      <div className="border-t border-border p-2.5">
      <OverallComment />
      <div className="flex items-center gap-2">
        <button
          onClick={() => void copyReview()}
          disabled={total === 0 && !hasOverall}
          className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-text text-[13px] font-medium text-bg transition-opacity disabled:opacity-40"
        >
          <ClipboardCopy size={14} /> Copy review <kbd className="text-[11px] opacity-60">{shortcut('⌘⇧C')}</kbd>
        </button>
        <button
          onClick={() => {
            if (!confirmClear) {
              setConfirmClear(true);
              clearTimeout(confirmTimer.current);
              confirmTimer.current = setTimeout(() => setConfirmClear(false), 2500);
              return;
            }
            clearTimeout(confirmTimer.current);
            setConfirmClear(false);
            void clearComments();
          }}
          disabled={total === 0 && !hasOverall}
          title="Delete every comment in this view, including the overall comment"
          className={`flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] transition-colors disabled:opacity-40 ${
            confirmClear ? 'bg-del text-white' : 'bg-surface text-text hover:bg-surface-hover'
          }`}
        >
          <Trash2 size={13} /> {confirmClear ? 'Confirm' : 'Clear'}
        </button>
      </div>
      </div>
    </aside>
  );
}

/** The review's overall comment: copied first, above the per-line comments. Saves as you type. */
function OverallComment() {
  const saved = useStore((s) => s.comments.find(isOverallComment)?.body ?? '');
  const scope = useStore((s) => s.scopeKey());
  const saveOverall = useStore((s) => s.saveOverall);
  const [body, setBody] = useState(saved);
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const ref = useRef<HTMLTextAreaElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dirty = useRef(false);

  // When switching scope, cancel any pending timer so it never saves into the new view.
  useEffect(() => {
    clearTimeout(timer.current);
    dirty.current = false;
    setBody(saved);
  }, [scope]);

  // A clear or external update replaces the text unless you're mid-edit.
  useEffect(() => {
    if (!dirty.current) setBody(saved);
  }, [saved]);

  // Flush any pending edit if the Review panel is closed before the 600ms debounce fires.
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (dirty.current) {
        dirty.current = false;
        void saveOverall(bodyRef.current);
      }
    },
    [saveOverall],
  );

  // Grow with the content.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(220, Math.max(64, el.scrollHeight))}px`;
  }, [body]);

  const flush = (text: string) => {
    clearTimeout(timer.current);
    dirty.current = false;
    void saveOverall(text);
  };

  return (
    <div className="relative mb-2">
      <textarea
        ref={ref}
        value={body}
        aria-label="Overall comment"
        onChange={(e) => {
          const text = e.target.value;
          setBody(text);
          dirty.current = true;
          clearTimeout(timer.current);
          timer.current = setTimeout(() => flush(text), 600);
        }}
        onBlur={() => dirty.current && flush(body)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') ref.current?.blur();
        }}
        className="block w-full resize-none rounded-lg border border-input-border bg-bg px-3 pt-2 pb-8 font-sans text-[13px] leading-relaxed text-text outline-none focus:border-input-focus"
      />
      <MicButton target={ref} className="absolute bottom-1.5 right-1.5" />
    </div>
  );
}
