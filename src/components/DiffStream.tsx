import { MultiFileDiff, Virtualizer } from '@pierre/diffs/react';
import type { DiffFileInput, DiffLineAnnotation, FileContents, SelectedLineRange } from '@pierre/diffs';
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DiffSummary, FileEntry } from '../api/tauri';
import { BASE_OPTIONS, LINE_HEIGHT, METRICS } from '../lib/diffs';
import { diffRoot, paintSingleRoot, paintTerms, searchTerm, selectedText, selectionTerm, type Term } from '../lib/highlight';
import { contentsKey, useStore, useVisibleFiles, type ContentsState } from '../state/store';
import { DiffToolbar } from './DiffToolbar';
import { FileComments } from './CommentBox';
import { FileHeader, HEADER_HEIGHT } from './FileHeader';
import { Minimap } from './Minimap';

/** Per-file hooks the comment layer plugs into (M3). */
export interface FileDecorations<A> {
  annotations?: DiffLineAnnotation<A>[];
  renderAnnotation?: (a: DiffLineAnnotation<A>) => ReactNode;
  onGutterClick?: (range: SelectedLineRange) => void;
  selectedLines?: SelectedLineRange | null;
  commentCount?: number;
}

type ObserveFn = (el: HTMLElement, path: string) => () => void;
const ObserveContext = createContext<ObserveFn | null>(null);

/**
 * Up to this many changed lines, every diff renders in full and the page
 * scrolls natively: no work on scroll, no rows appearing late, and no scroll
 * corrections (which cancel WebKit's trackpad momentum). Bigger diffs render
 * only the lines near the viewport.
 */
const VIRTUALIZE_ABOVE = 10_000;
/** Also virtualize (and load lazily) past this many files: thousands of tiny files are cheap in lines but each is a shadow root. */
const VIRTUALIZE_ABOVE_FILES = 400;

/** Same shape as the library's Virtualizer, without virtualizing. */
function PlainScroller({ className, contentClassName, children }: { className?: string; contentClassName?: string; children: ReactNode }) {
  return (
    <div className={className}>
      <div className={contentClassName}>{children}</div>
    </div>
  );
}

/**
 * Keep the term highlights painted while rows render, expand or reload: repaint
 * (once per frame) on DOM changes in the stream and in each painted shadow root.
 */
function useTermHighlights(container: HTMLElement | null, same: { path: string; term: Term } | null, query: string) {
  const [debounced, setDebounced] = useState(query);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 200);
    return () => clearTimeout(t);
  }, [query]);
  const search = useMemo(() => searchTerm(debounced), [debounced]);

  useEffect(() => {
    if (!container || (!same && !search)) return;
    let frame = 0;
    let fullNeeded = false;
    const dirtyRoots = new Set<ShadowRoot>();
    const watched = new WeakSet<ShadowRoot>();
    const observer = new MutationObserver((records) => {
      for (const r of records) {
        const root = r.target.getRootNode();
        if (root instanceof ShadowRoot) dirtyRoots.add(root);
        else fullNeeded = true;
      }
      if (!frame) frame = requestAnimationFrame(flush);
    });
    function watchRoot(root: ShadowRoot) {
      if (watched.has(root)) return;
      watched.add(root);
      observer.observe(root, { childList: true, subtree: true, characterData: true });
    }
    function paintAll() {
      for (const root of paintTerms(container!, same, search)) watchRoot(root);
    }
    function flush() {
      frame = 0;
      if (fullNeeded) {
        fullNeeded = false;
        dirtyRoots.clear();
        paintAll();
        return;
      }
      for (const root of dirtyRoots) {
        const section = root.host.closest<HTMLElement>('section[data-path]');
        if (section?.dataset.path) paintSingleRoot(root, section.dataset.path, same, search);
      }
      dirtyRoots.clear();
    }
    observer.observe(container, { childList: true, subtree: true });
    paintAll();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      paintTerms(container, null, null);
    };
  }, [container, same, search]);
}

/** Rough height of a file before its contents load, so the scrollbar is stable. */
function estimateHeight(f: FileEntry): number {
  const rows = Math.min(400, Math.round((f.additions + f.deletions) * 1.25) + 8);
  return rows * LINE_HEIGHT;
}

export function DiffStream<A>({ decorations }: { decorations: (path: string) => FileDecorations<A> }) {
  const summary = useStore((s) => s.summary);
  const loading = useStore((s) => s.loading);
  const error = useStore((s) => s.error);
  const repo = useStore((s) => s.repo);
  const scrollRequest = useStore((s) => s.scrollRequest);
  const setActivePath = useStore((s) => s.setActivePath);
  const files = useVisibleFiles();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
  const sections = useRef(new Map<string, HTMLElement>());
  const search = useStore((s) => s.search);
  const [same, setSame] = useState<{ path: string; term: Term } | null>(null);
  useTermHighlights(scrollRoot, same, search);

  // Selecting a term (double-click, or drag within a line) marks its other occurrences in that file.
  const onMouseUp = (e: React.MouseEvent) => {
    const section = (e.target as Element).closest<HTMLElement>('section[data-path]');
    // After the browser has finished extending the selection (double-click).
    requestAnimationFrame(() => {
      const root = section ? diffRoot(section) : null;
      const term = root ? selectionTerm(selectedText(root)) : null;
      setSame((prev) => {
        if (!term || !section) return null;
        const next = { path: section.dataset.path!, term };
        return prev && prev.path === next.path && prev.term.text === term.text ? prev : next;
      });
    });
  };

  const virtualize =
    (summary?.total_additions ?? 0) + (summary?.total_deletions ?? 0) > VIRTUALIZE_ABOVE || (summary?.files.length ?? 0) > VIRTUALIZE_ABOVE_FILES;
  const Scroller = virtualize ? Virtualizer : PlainScroller;

  useEffect(() => {
    setScrollRoot((wrapperRef.current?.firstElementChild as HTMLElement) ?? null);
  }, [virtualize]);

  // When rendering in full, load every file now (a few at a time) so heights
  // settle at once instead of jumping as you scroll toward them.
  const loadContents = useStore((s) => s.loadContents);
  useEffect(() => {
    if (!summary || virtualize) return;
    let cancelled = false;
    const queue = files.map((f) => f.path);
    const worker = async () => {
      for (let path = queue.shift(); path && !cancelled; path = queue.shift()) await loadContents(path);
    };
    void Promise.all([worker(), worker(), worker(), worker()]);
    return () => {
      cancelled = true;
    };
  }, [summary, files, virtualize, loadContents]);

  const register = useCallback((path: string, el: HTMLElement | null) => {
    if (el) sections.current.set(path, el);
    else sections.current.delete(path);
  }, []);

  // Single shared IntersectionObserver for all FileSections (instead of one per file).
  const [observer, setObserver] = useState<IntersectionObserver | null>(null);
  const ioPaths = useRef(new WeakMap<Element, string>());
  useEffect(() => {
    if (!scrollRoot) {
      setObserver(null);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const path = ioPaths.current.get(entry.target);
          io.unobserve(entry.target);
          if (path) void loadContents(path);
        }
      },
      { root: scrollRoot, rootMargin: '1500px 0px' },
    );
    setObserver(io);
    return () => {
      io.disconnect();
      setObserver(null);
    };
  }, [scrollRoot, loadContents]);

  const observeSection = useCallback<ObserveFn>(
    (el, path) => {
      if (!observer) return () => {};
      ioPaths.current.set(el, path);
      observer.observe(el);
      return () => {
        observer.unobserve(el);
        ioPaths.current.delete(el);
      };
    },
    [observer],
  );

  // Track which file is at the top of the viewport using O(log N) binary search.
  useEffect(() => {
    if (!scrollRoot || !files.length) return;
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const top = scrollRoot.scrollTop + 4;
        let lo = 0;
        let hi = files.length - 1;
        let current: string | null = files[0]?.path ?? null;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const el = sections.current.get(files[mid].path);
          if (!el) {
            // Fallback to linear scan if refs are incomplete.
            for (const f of files) {
              const s = sections.current.get(f.path);
              if (!s) continue;
              if (s.offsetTop <= top) current = f.path;
              else break;
            }
            break;
          }
          if (el.offsetTop <= top) {
            current = files[mid].path;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        setActivePath(current);
      });
    };
    onScroll();
    scrollRoot.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      scrollRoot.removeEventListener('scroll', onScroll);
    };
  }, [scrollRoot, files, setActivePath]);

  // Scroll to a file (and optionally a line) when asked.
  useEffect(() => {
    if (!scrollRequest || !scrollRoot) return;
    const el = sections.current.get(scrollRequest.path);
    if (!el) return;
    scrollRoot.scrollTo({ top: el.offsetTop });
    if (scrollRequest.line != null) {
      scrollToLine(scrollRoot, el, scrollRequest.line, scrollRequest.side ?? 'new');
    }
  }, [scrollRequest, scrollRoot]);

  // Reset to the top when the diff (mode) changes.
  const modeIdentity = summary ? `${summary.base_label}|${summary.target_label}` : '';
  useEffect(() => {
    scrollRoot?.scrollTo({ top: 0 });
  }, [modeIdentity, scrollRoot]);

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {repo && summary && summary.files.length > 0 && <DiffToolbar shown={files.length} />}
    <div className="flex min-h-0 flex-1">
    <div ref={wrapperRef} onMouseUp={onMouseUp} className="relative min-w-0 flex-1">
      <Scroller className="absolute inset-0 overflow-auto" contentClassName="relative min-h-full" config={{ overscrollSize: 1200 }}>
        <ObserveContext.Provider value={observeSection}>
          {!repo && <Empty title="No repository open" body="Open a git repository to review its changes." />}
          {repo && error && <Empty title="Couldn't load the diff" body={error} />}
          {repo && !error && !summary && loading && <div className="p-6 text-[13px] text-muted">Loading…</div>}
          {repo && summary && summary.files.length === 0 && (
            <Empty title="No changes" body={`${summary.base_label} and ${summary.target_label} are identical.`} />
          )}
          {repo && summary && summary.files.length > 0 && files.length === 0 && (
            <Empty title="No files match the filters" body="Clear the file filter or the search, or pick other file types above." />
          )}
          {summary &&
            files.map((f) => <FileSection key={f.path} file={f} summary={summary} register={register} decorations={decorations(f.path)} />)}
          {files.length > 0 && <div className="h-[40vh]" />}
        </ObserveContext.Provider>
      </Scroller>
    </div>
    {repo && summary && files.length > 0 && <Minimap scrollRoot={scrollRoot} files={files} sections={sections} />}
    </div>
    </div>
  );
}

/** Scroll so `line` is visible, once the file's rows exist in its shadow DOM. */
function scrollToLine(root: HTMLElement, section: HTMLElement, line: number, side: 'old' | 'new', tries = 20) {
  const host = section.querySelector('diffs-container') as HTMLElement | null;
  const shadow = host?.shadowRoot;
  // Unified rows: `data-line` is the new-side number (old-side on
  // deletions); context rows carry the old number in `data-alt-line`.
  const selector =
    side === 'old'
      ? `[data-line-type='change-deletion'][data-line="${line}"], [data-line][data-alt-line="${line}"]`
      : `[data-line="${line}"]:not([data-line-type='change-deletion'])`;
  const row = shadow?.querySelector<HTMLElement>(selector);
  if (row) {
    const y = row.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
    root.scrollTo({ top: Math.max(0, y - HEADER_HEIGHT - 80) });
    return;
  }
  if (tries > 0) requestAnimationFrame(() => scrollToLine(root, section, line, side, tries - 1));
}

function Empty({ title, body }: { title: string; body: string }) {
  return (
    <div className="flex h-[60vh] flex-col items-center justify-center gap-1.5 text-center">
      <div className="text-[15px] text-text">{title}</div>
      <div className="max-w-md whitespace-pre-wrap text-[13px] text-muted">{body}</div>
    </div>
  );
}

interface SectionProps<A> {
  file: FileEntry;
  summary: DiffSummary;
  register: (path: string, el: HTMLElement | null) => void;
  decorations: FileDecorations<A>;
}

const FileSection = memo(function FileSection<A>({ file, summary, register, decorations }: SectionProps<A>) {
  const key = contentsKey(summary, file.path);
  const contents = useStore((s) => s.contents[key]);
  const collapsed = useStore((s) => !!s.collapsed[file.path]);
  const toggleCollapsed = useStore((s) => s.toggleCollapsed);
  const observe = useContext(ObserveContext);
  const ref = useRef<HTMLElement | null>(null);

  // On a live refresh the tree pair changes and contents reload. Keep showing
  // the previous diff for this path until the new contents arrive.
  // The entry (blob ids) travels with its contents: the renderer caches by
  // the blob-id cacheKey, so old text under the new id would stick.
  const lastReady = useRef<{ contents: ContentsState; summary: DiffSummary; file: FileEntry } | null>(null);
  const ready = contents && contents !== 'loading';
  if (ready) lastReady.current = { contents, summary, file };
  const stale = !ready && lastReady.current;
  const shown = ready ? contents : stale ? lastReady.current!.contents : contents;
  const shownSummary = ready || !stale ? summary : lastReady.current!.summary;
  const shownFile = ready || !stale ? file : lastReady.current!.file;

  const setRef = useCallback(
    (el: HTMLElement | null) => {
      ref.current = el;
      register(file.path, el);
    },
    [file.path, register],
  );

  // Load contents when the file is about to scroll into view (shared observer).
  // `key` too: after a refresh the old request is discarded and the section
  // must be observed again for the new blobs.
  useEffect(() => {
    if (contents || !observe || !ref.current) return;
    return observe(ref.current, file.path);
  }, [contents, observe, file.path, key]);

  return (
    <section ref={setRef} data-path={file.path} className="border-b border-border">
      <FileHeader file={file} collapsed={collapsed} commentCount={decorations.commentCount ?? 0} onToggle={() => toggleCollapsed(file.path)} />
      <FileComments path={file.path} />
      {!collapsed && <FileBody file={shownFile} summary={shownSummary} contents={shown} decorations={decorations} />}
    </section>
  );
}) as <A>(p: SectionProps<A>) => ReactNode;

function FileBody<A>({ file, summary, contents, decorations }: { file: FileEntry; summary: DiffSummary; contents: ContentsState | undefined; decorations: FileDecorations<A> }) {
  const files = useMemo(() => {
    if (!contents || contents === 'loading' || 'error' in contents || contents.skipped) return null;
    const oldName = file.old_path ?? file.path;
    // Blob ids when known, so highlighting survives refreshes that didn't touch this file.
    const oldId = file.old_oid ?? summary.base_tree;
    const newId = file.new_oid ?? summary.target_tree;
    const oldFile: FileContents | null =
      contents.old == null ? null : { name: oldName, contents: contents.old, cacheKey: `${oldId}:${oldName}` };
    const newFile: FileContents | null =
      contents.new == null ? null : { name: file.path, contents: contents.new, cacheKey: `${newId}:${file.path}` };
    return { oldFile, newFile };
  }, [contents, file.path, file.old_path, file.old_oid, file.new_oid, summary.base_tree, summary.target_tree]);

  const { onGutterClick } = decorations;
  const themeType = useStore((s) => s.settings.theme);
  const options = useMemo(
    () => ({
      ...BASE_OPTIONS,
      themeType,
      enableGutterUtility: !!onGutterClick,
      onGutterUtilityClick: onGutterClick,
    }),
    [onGutterClick, themeType],
  ) as typeof BASE_OPTIONS;

  if (!contents || contents === 'loading') {
    return <div style={{ height: estimateHeight(file) }} />;
  }
  if ('error' in contents) {
    return <Placeholder>Couldn't load this file: {contents.error}</Placeholder>;
  }
  if (contents.skipped === 'binary' || file.is_binary) {
    return <Placeholder>Binary file not shown.</Placeholder>;
  }
  if (contents.skipped === 'too_large') {
    return <Placeholder>File is larger than 2 MB and isn't shown.</Placeholder>;
  }
  if (contents.skipped === 'submodule') {
    return <Placeholder>Submodule: the commit it points to changed.</Placeholder>;
  }
  if (!files || (files.oldFile == null && files.newFile == null)) {
    return <Placeholder>No content.</Placeholder>;
  }
  if (files.oldFile?.contents === files.newFile?.contents) {
    return <Placeholder>{file.old_path ? 'Renamed without changes.' : 'No content changes (mode or type change only).'}</Placeholder>;
  }

  return (
    <MultiFileDiff<A>
      {...(files as DiffFileInput)}
      options={options as never}
      metrics={METRICS}
      lineAnnotations={decorations.annotations}
      renderAnnotation={decorations.renderAnnotation}
      selectedLines={decorations.selectedLines}
    />
  );
}

function Placeholder({ children }: { children: ReactNode }) {
  return <div className="px-10 py-5 text-[13px] text-muted">{children}</div>;
}
