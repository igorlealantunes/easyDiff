import type { DiffLineAnnotation, SelectedLineRange } from '@pierre/diffs';
import { Pencil, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Comment, Side } from '../api/tauri';
import { anchor, isFileComment, isOverallComment, sideText, type Anchored } from '../lib/anchors';
import { shortcut } from '../lib/platform';
import { contentsKey, isReady, useStore } from '../state/store';
import type { FileDecorations } from './DiffStream';
import { MicButton } from './MicButton';

export type AnnotationMeta = { kind: 'comment'; id: string; outdated: boolean; start: number; end: number } | { kind: 'draft' };

const toAnnotationSide = (s: Side) => (s === 'old' ? 'deletions' : 'additions');
const fromSelectionSide = (s: string | undefined): Side => (s === 'deletions' ? 'old' : 'new');

/** Textarea editor: ⌘/Ctrl+Enter saves, Esc cancels. */
export function CommentEditor({ initial = '', label, onSave, onCancel }: { initial?: string; label: string; onSave: (body: string) => void; onCancel: () => void }) {
  const [body, setBody] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  // Grow with the content.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(320, el.scrollHeight)}px`;
  }, [body]);

  return (
    <div className="flex flex-col gap-2">
      <textarea
        ref={ref}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            if (body.trim()) onSave(body);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
        placeholder="Leave a comment for the agent…"
        rows={2}
        className="w-full resize-none rounded-lg border border-input-border bg-bg px-3 py-2 font-sans text-[13px] leading-relaxed text-text outline-none placeholder:text-muted focus:border-input-focus"
      />
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[12px] text-muted">{label}</span>
        <MicButton target={ref} />
        <button onClick={onCancel} className="rounded-md px-2.5 py-1 text-[12.5px] text-muted transition-colors hover:bg-surface hover:text-text">
          Cancel <kbd className="ml-1 text-[11px] opacity-70">esc</kbd>
        </button>
        <button
          onClick={() => body.trim() && onSave(body)}
          disabled={!body.trim()}
          className="rounded-md bg-text px-2.5 py-1 text-[12.5px] font-medium text-bg transition-opacity disabled:opacity-40"
        >
          Comment <kbd className="ml-1 text-[11px] opacity-60">{shortcut('⌘↵')}</kbd>
        </button>
      </div>
    </div>
  );
}

const rangeLabel = (start: number, end: number, side: Side) =>
  start === 0 ? 'Whole file' : `${start === end ? `Line ${start}` : `Lines ${start}-${end}`} (${side})`;

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-3 py-2 font-sans" style={{ whiteSpace: 'normal' }}>
      <div className="max-w-[760px] rounded-[10px] border border-card-border bg-card p-3">{children}</div>
    </div>
  );
}

function SavedComment({ comment, meta }: { comment: Comment; meta: Extract<AnnotationMeta, { kind: 'comment' }> }) {
  const editing = useStore((s) => s.editingId === comment.id);
  const setEditing = useStore((s) => s.setEditing);
  const updateComment = useStore((s) => s.updateComment);
  const deleteComment = useStore((s) => s.deleteComment);

  if (editing) {
    return (
      <Card>
        <CommentEditor
          initial={comment.body}
          label={rangeLabel(meta.start, meta.end, comment.side)}
          onSave={(b) => void updateComment(comment.id, b)}
          onCancel={() => setEditing(null)}
        />
      </Card>
    );
  }
  return (
    <Card>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex items-center gap-2 text-[12px] text-muted">
            <span>{rangeLabel(meta.start, meta.end, comment.side)}</span>
            {meta.outdated && <span className="rounded-full border border-warn/40 px-1.5 text-[11px] text-warn">outdated</span>}
          </div>
          <div className="selectable whitespace-pre-wrap break-words text-[13px] leading-relaxed text-text">{comment.body}</div>
        </div>
        <div className="flex shrink-0 gap-0.5">
          <button title="Edit" onClick={() => setEditing(comment.id)} className="rounded-md p-1.5 text-muted transition-colors hover:bg-surface hover:text-text">
            <Pencil size={13} />
          </button>
          <button title="Delete" onClick={() => void deleteComment(comment.id)} className="rounded-md p-1.5 text-muted transition-colors hover:bg-surface hover:text-del">
            <Trash2 size={13} />
          </button>
        </div>
      </div>
    </Card>
  );
}

function DraftBox() {
  const draft = useStore((s) => s.draft);
  const saveDraft = useStore((s) => s.saveDraft);
  const cancelDraft = useStore((s) => s.cancelDraft);
  if (!draft) return null;
  return (
    <Card>
      <CommentEditor label={rangeLabel(draft.start, draft.end, draft.side)} onSave={(b) => void saveDraft(b)} onCancel={cancelDraft} />
    </Card>
  );
}

const EMPTY_COMMENTS: Comment[] = [];

// Paths with whole-file comments, computed once per comments array (each
// FileComments selector is then O(1) on every store update, not O(comments)).
const fileCommentPaths = new WeakMap<Comment[], Set<string>>();
function pathsWithFileComments(comments: Comment[]): Set<string> {
  let set = fileCommentPaths.get(comments);
  if (!set) {
    set = new Set(comments.filter(isFileComment).map((c) => c.path));
    fileCommentPaths.set(comments, set);
  }
  return set;
}

/** Whole-file comments and the whole-file draft, shown under the file header. */
export function FileComments({ path }: { path: string }) {
  const draft = useStore((s) => (s.draft?.path === path && s.draft.start === 0 ? s.draft : null));
  const hasFileComments = useStore((s) => pathsWithFileComments(s.comments).has(path));
  const comments = useStore((s) => (hasFileComments ? s.comments : EMPTY_COMMENTS));
  const list = useMemo(
    () => (hasFileComments ? comments.filter((c) => c.path === path && isFileComment(c)) : EMPTY_COMMENTS),
    [hasFileComments, comments, path],
  );
  if (!list.length && !draft) return null;
  return (
    <div className="border-b border-border bg-subtle py-1">
      {list.map((c) => (
        <SavedComment key={c.id} comment={c} meta={{ kind: 'comment', id: c.id, outdated: false, start: 0, end: 0 }} />
      ))}
      {draft && <DraftBox />}
    </div>
  );
}

function AnnotationView({ meta }: { meta: AnnotationMeta }) {
  const comment = useStore((s) => (meta.kind === 'comment' ? s.comments.find((c) => c.id === meta.id) : undefined));
  if (meta.kind === 'draft') return <DraftBox />;
  if (!comment) return null;
  return <SavedComment comment={comment} meta={meta} />;
}

// Stable across renders, so the diff components don't re-render for nothing.
const renderAnnotation = (a: DiffLineAnnotation<AnnotationMeta>) => <AnnotationView meta={a.metadata} />;

/** Comments of the current view, re-anchored against the loaded contents. */
export function useAnchoredComments(): Map<string, Anchored[]> {
  const comments = useStore((s) => s.comments);
  const summary = useStore((s) => s.summary);
  // Only re-run when contents for a path that actually has a line comment finishes loading,
  // avoiding full App re-renders on every file load.
  const relevantContentsSig = useStore((s) => {
    if (!s.summary || s.comments.length === 0) return '';
    let sig = '';
    for (const c of s.comments) {
      if (isOverallComment(c) || isFileComment(c)) continue;
      const k = contentsKey(s.summary, c.path);
      sig += `${k}:${isReady(s.contents[k]) ? '1' : '0'}|`;
    }
    return sig;
  });
  return useMemo(() => {
    const byPath = new Map<string, Anchored[]>();
    const contents = useStore.getState().contents;
    for (const c of comments) {
      if (isOverallComment(c)) continue;
      if (isFileComment(c)) {
        const list = byPath.get(c.path) ?? [];
        list.push({ comment: c, start: 0, end: 0, outdated: false });
        byPath.set(c.path, list);
        continue;
      }
      const loaded = summary ? contents[contentsKey(summary, c.path)] : undefined;
      const a: Anchored = isReady(loaded)
        ? anchor(c, sideText(loaded, c.side))
        : { comment: c, start: c.start_line, end: c.end_line, outdated: false };
      const list = byPath.get(c.path) ?? [];
      list.push(a);
      byPath.set(c.path, list);
    }
    for (const list of byPath.values()) list.sort((x, y) => x.start - y.start);
    return byPath;
  }, [comments, summary, relevantContentsSig]);
}

/**
 * Per-file decorations for DiffStream: comment annotations, the draft box,
 * the gutter "+" handler and the draft's line highlight. Results are cached
 * per path so unchanged files keep identical props.
 */
export function useCommentDecorations(anchored: Map<string, Anchored[]>): (path: string) => FileDecorations<AnnotationMeta> {
  const repoRoot = useStore((s) => s.repo?.root ?? null);
  const draft = useStore((s) => s.draft);
  const startDraft = useStore((s) => s.startDraft);
  const cache = useRef(new Map<string, { sig: string; value: FileDecorations<AnnotationMeta> }>());
  const handlers = useRef(new Map<string, (r: SelectedLineRange) => void>());

  useEffect(() => {
    cache.current.clear();
    handlers.current.clear();
  }, [repoRoot]);

  const handlerFor = useCallback(
    (path: string) => {
      let h = handlers.current.get(path);
      if (!h) {
        h = (range: SelectedLineRange) => {
          const side = fromSelectionSide(range.endSide ?? range.side);
          // A drag from a deleted line to an added one mixes old and new line
          // numbers; keep only the end side's line rather than a bogus range.
          const crossSide = range.endSide != null && range.side != null && range.endSide !== range.side;
          const start = crossSide ? range.end : Math.min(range.start, range.end);
          const end = crossSide ? range.end : Math.max(range.start, range.end);
          startDraft({ path, side, start, end });
        };
        handlers.current.set(path, h);
      }
      return h;
    },
    [startDraft],
  );

  return useCallback(
    (path: string) => {
      const all = anchored.get(path) ?? [];
      // Whole-file comments and drafts render under the header, not on a line.
      const list = all.filter((a) => !isFileComment(a.comment));
      const d = draft?.path === path && draft.start > 0 ? draft : null;
      const sig = JSON.stringify([all.map((a) => [a.comment.id, a.start, a.end, a.outdated, a.comment.side]), d]);
      const hit = cache.current.get(path);
      if (hit && hit.sig === sig) return hit.value;

      const annotations: DiffLineAnnotation<AnnotationMeta>[] = list.map((a) => ({
        side: toAnnotationSide(a.comment.side),
        lineNumber: a.end,
        metadata: { kind: 'comment', id: a.comment.id, outdated: a.outdated, start: a.start, end: a.end },
      }));
      if (d) annotations.push({ side: toAnnotationSide(d.side), lineNumber: d.end, metadata: { kind: 'draft' } });
      const value: FileDecorations<AnnotationMeta> = {
        annotations,
        renderAnnotation,
        onGutterClick: handlerFor(path),
        selectedLines: d ? { start: d.start, end: d.end, side: toAnnotationSide(d.side) } : null,
        commentCount: all.length,
      };
      cache.current.set(path, { sig, value });
      return value;
    },
    [anchored, draft, handlerFor],
  );
}
