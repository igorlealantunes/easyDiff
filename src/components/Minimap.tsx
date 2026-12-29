import { useEffect, useRef, type MutableRefObject } from 'react';
import type { FileEntry } from '../api/tauri';
import { LINE_HEIGHT, METRICS, SEPARATOR_HEIGHT } from '../lib/diffs';
import { buildModel, RowKind, Tok, tokenize, type FileModel } from '../lib/minimap';
import { diffMeta } from '../lib/unified';
import { contentsKey, isReady, useStore, type ContentsState } from '../state/store';
import { HEADER_HEIGHT } from './FileHeader';

export const MINIMAP_WIDTH = 104;
/** Minimap pixels per diff row, and the matching vertical scale. */
const ROW = 3;
const SCALE = ROW / LINE_HEIGHT;
const BAR = 2;
const CHAR = 1;
const PAD_X = 6;
const MAX_COLS = Math.floor((MINIMAP_WIDTH - PAD_X - 4) / CHAR);
const PREFETCH_MAX_FILES = 400;
const PREFETCH_MAX_LINES = 40_000;

interface Palette {
  tok: string[];
  add: string;
  del: string;
  addBar: string;
  delBar: string;
  header: string;
  separator: string;
  view: string;
  viewActive: string;
}

function readPalette(): Palette {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const mix = (color: string, pct: number) => {
    const [r, g, b, a] = resolve(color);
    return `rgba(${r},${g},${b},${((a / 255) * pct) / 100})`;
  };
  const text = v('--text');
  const muted = v('--text-muted');
  const tok: string[] = [];
  tok[Tok.Plain] = mix(text, 55);
  tok[Tok.Punct] = mix(muted, 55);
  tok[Tok.Keyword] = mix(v('--syn-literal'), 80);
  tok[Tok.Type] = mix(v('--syn-number'), 80);
  tok[Tok.Func] = mix(v('--syn-key'), 85);
  tok[Tok.String] = mix(v('--syn-string'), 80);
  tok[Tok.Number] = mix(v('--syn-number'), 80);
  tok[Tok.Comment] = mix(muted, 35);
  return {
    tok,
    add: mix(v('--add-accent'), 22),
    del: mix(v('--del-accent'), 22),
    addBar: v('--add-accent'),
    delBar: v('--del-accent'),
    header: mix(text, 10),
    separator: mix(text, 5),
    view: mix(text, 9),
    viewActive: mix(text, 15),
  };
}

// Theme variables can be any CSS colour; let a 1px canvas resolve them to RGBA.
let probe: CanvasRenderingContext2D | null = null;
function resolve(color: string): [number, number, number, number] {
  probe ??= Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!;
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = '#000';
  probe.fillStyle = color || '#888';
  probe.fillRect(0, 0, 1, 1);
  const d = probe.getImageData(0, 0, 1, 1).data;
  return [d[0], d[1], d[2], d[3]];
}

// Models are cached per loaded contents object, so they rebuild only when the
// file's contents change.
const models = new WeakMap<object, FileModel>();
function modelFor(file: FileEntry, c: ContentsState | undefined): FileModel | null {
  // Neither side present (e.g. a submodule pointer): nothing to draw.
  if (!isReady(c) || (c.old == null && c.new == null)) return null;
  let m = models.get(c);
  if (!m) {
    m = buildModel(c.old, c.new, file.path, diffMeta(c, file.path));
    models.set(c, m);
  }
  return m;
}

// Cache section -> diffs-container lookup to avoid querySelector inside every rAF paint.
const hostCache = new WeakMap<HTMLElement, HTMLElement>();
function diffHostFor(section: HTMLElement): HTMLElement | null {
  const cached = hostCache.get(section);
  if (cached && cached.isConnected) return cached;
  const host = section.querySelector('diffs-container') as HTMLElement | null;
  if (host) hostCache.set(section, host);
  return host;
}

/** First file index whose bottom edge reaches `top`, via binary search. */
function firstVisibleFile(files: FileEntry[], sections: Map<string, HTMLElement>, top: number): number {
  let lo = 0;
  let hi = files.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const el = sections.get(files[mid].path);
    if (!el) return 0; // Incomplete refs: fall back to scanning from 0.
    if (el.offsetTop + el.offsetHeight < top) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * A scaled overview of the whole diff stream. Click to jump, drag to scroll.
 * Draws only what's in its own window, at most once per frame.
 */
export function Minimap({ scrollRoot, files, sections }: { scrollRoot: HTMLElement | null; files: FileEntry[]; sections: MutableRefObject<Map<string, HTMLElement>> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const filesRef = useRef(files);
  filesRef.current = files;
  const schedule = useRef<() => void>(() => {});
  const dragging = useRef(false);
  const hovering = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap || !scrollRoot) return;
    const ctx = canvas.getContext('2d', { alpha: true })!;
    let palette = readPalette();
    let paletteTheme = document.documentElement.dataset.theme;
    let frame = 0;
    let width = 0;
    let height = 0;

    const geometry = () => {
      const clientH = scrollRoot.clientHeight;
      const maxScroll = Math.max(0, scrollRoot.scrollHeight - clientH);
      const content = scrollRoot.scrollHeight * SCALE;
      const sliderH = Math.max(12, clientH * SCALE);
      // Content shorter than the minimap maps 1:1; taller content scrolls the
      // minimap so the slider stays proportional (as in VS Code).
      const overflow = content > height;
      const offset = overflow && maxScroll > 0 ? (scrollRoot.scrollTop / maxScroll) * (content - height) : 0;
      const sliderTop = scrollRoot.scrollTop * SCALE - offset;
      return { clientH, maxScroll, content, sliderH, overflow, offset, sliderTop };
    };

    const draw = () => {
      frame = 0;
      if (!width || !height) return;
      const theme = document.documentElement.dataset.theme;
      if (theme !== paletteTheme) {
        palette = readPalette();
        paletteTheme = theme;
      }
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const g = geometry();
      const top = g.offset / SCALE;
      const bottom = (g.offset + height) / SCALE;
      const s = useStore.getState();
      const summary = s.summary;
      if (!summary) return;
      const rootTop = scrollRoot.getBoundingClientRect().top - scrollRoot.scrollTop;

      const list = filesRef.current;
      const startIdx = firstVisibleFile(list, sections.current, top);
      for (let fi = startIdx; fi < list.length; fi++) {
        const f = list[fi];
        const section = sections.current.get(f.path);
        if (!section) continue;
        const sTop = section.offsetTop;
        const sH = section.offsetHeight;
        if (sTop + sH < top) continue;
        if (sTop > bottom) break;
        const y0 = sTop * SCALE - g.offset;
        // File header band.
        ctx.fillStyle = palette.header;
        ctx.fillRect(0, y0, width, Math.max(2, HEADER_HEIGHT * SCALE));

        const model = s.collapsed[f.path] ? null : modelFor(f, s.contents[contentsKey(summary, f.path)]);
        const host = model && diffHostFor(section);
        if (!model || !host || model.kinds.length === 0) continue;
        // Rows are spread over the rendered body, so the map stays aligned even
        // when comments or separators change its height.
        const bodyTop = host.getBoundingClientRect().top - rootTop + METRICS.spacing;
        const bodyH = host.offsetHeight - 2 * METRICS.spacing;
        if (bodyH <= 0) continue;
        const unit = bodyH / model.totalUnits;
        const rowH = Math.max(1, unit * SCALE);
        const bar = Math.min(BAR, rowH);
        // Only rows inside the window.
        const first = Math.max(0, lowerBound(model.tops, (top - bodyTop) / unit) - 1);
        for (let i = first; i < model.kinds.length; i++) {
          const yDoc = bodyTop + model.tops[i] * unit;
          if (yDoc > bottom) break;
          const y = yDoc * SCALE - g.offset;
          const kind = model.kinds[i];
          if (kind === RowKind.Separator) {
            ctx.fillStyle = palette.separator;
            ctx.fillRect(0, y, width, Math.max(1, (SEPARATOR_HEIGHT - 4) * SCALE));
            continue;
          }
          if (kind === RowKind.Add || kind === RowKind.Del) {
            ctx.fillStyle = kind === RowKind.Add ? palette.add : palette.del;
            ctx.fillRect(0, y, width, rowH);
            ctx.fillStyle = kind === RowKind.Add ? palette.addBar : palette.delBar;
            ctx.fillRect(0, y, 2, rowH);
          }
          let runs = model.runs[i];
          if (!runs) runs = model.runs[i] = tokenize(model.texts[i], MAX_COLS);
          const ty = y + (rowH - bar) / 2;
          for (let r = 0; r < runs.length; r += 3) {
            ctx.fillStyle = palette.tok[runs[r + 2]];
            ctx.fillRect(PAD_X + runs[r] * CHAR, ty, runs[r + 1] * CHAR, bar);
          }
        }
      }

      // Viewport slider.
      ctx.fillStyle = dragging.current || hovering.current ? palette.viewActive : palette.view;
      ctx.fillRect(0, g.sliderTop, width, g.sliderH);
    };

    const request = () => {
      if (!frame) frame = requestAnimationFrame(draw);
    };
    schedule.current = request;

    const resize = () => {
      const r = wrap.getBoundingClientRect();
      width = r.width;
      height = r.height;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      request();
    };
    resize();

    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    // Content height changes as files load or collapse.
    const contentRo = new ResizeObserver(request);
    if (scrollRoot.firstElementChild) contentRo.observe(scrollRoot.firstElementChild);
    scrollRoot.addEventListener('scroll', request, { passive: true });
    const unsub = useStore.subscribe((s, prev) => {
      if (s.contents !== prev.contents || s.collapsed !== prev.collapsed || s.summary !== prev.summary || s.settings.theme !== prev.settings.theme) request();
    });

    // Pointer: clicking outside the slider centres the view there; dragging
    // moves the slider. Both set scrollTop directly.
    const toScroll = (sliderTop: number) => {
      const g = geometry();
      if (g.overflow) {
        const track = height - g.sliderH;
        return track > 0 ? (sliderTop / track) * g.maxScroll : 0;
      }
      return sliderTop / SCALE;
    };
    let grab = 0;
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const y = e.clientY - canvas.getBoundingClientRect().top;
      const g = geometry();
      if (y >= g.sliderTop && y <= g.sliderTop + g.sliderH) grab = y - g.sliderTop;
      else {
        grab = g.sliderH / 2;
        // Jump: in an overflowing map, a point maps to content via the offset.
        scrollRoot.scrollTop = g.overflow ? (y + g.offset) / SCALE - g.clientH / 2 : toScroll(y - grab);
      }
      dragging.current = true;
      canvas.setPointerCapture(e.pointerId);
      request();
    };
    const onMove = (e: PointerEvent) => {
      if (!dragging.current) return;
      const y = e.clientY - canvas.getBoundingClientRect().top;
      scrollRoot.scrollTop = toScroll(y - grab);
    };
    const onUp = () => {
      dragging.current = false;
      request();
    };
    const onEnter = () => {
      hovering.current = true;
      request();
    };
    const onLeave = () => {
      hovering.current = false;
      request();
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      scrollRoot.scrollTop += e.deltaY;
    };
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('pointerenter', onEnter);
    canvas.addEventListener('pointerleave', onLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      contentRo.disconnect();
      unsub();
      scrollRoot.removeEventListener('scroll', request);
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      canvas.removeEventListener('pointerenter', onEnter);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('wheel', onWheel);
    };
  }, [scrollRoot, sections]);

  // New file list (filters, mode): redraw.
  useEffect(() => schedule.current(), [files]);

  // Load the remaining files in the background so the map covers the whole
  // diff, one at a time and only while idle. Very large diffs stay lazy.
  const summary = useStore((s) => s.summary);
  useEffect(() => {
    if (!summary) return;
    const lines = files.reduce((n, f) => n + f.additions + f.deletions, 0);
    if (files.length > PREFETCH_MAX_FILES || lines > PREFETCH_MAX_LINES) return;
    let cancelled = false;
    const idle = () => new Promise<void>((r) => ('requestIdleCallback' in window ? requestIdleCallback(() => r(), { timeout: 300 }) : setTimeout(r, 40)));
    void (async () => {
      for (const f of files) {
        if (cancelled) return;
        const s = useStore.getState();
        if (s.summary !== summary) return;
        const key = contentsKey(summary, f.path);
        if (!s.contents[key]) {
          await idle();
          if (cancelled) return;
          await s.loadContents(f.path);
        }
        // Pre-build the minimap model during idle time so scrolling doesn't parse inside rAF.
        const loaded = useStore.getState().contents[key];
        if (isReady(loaded) && !models.has(loaded)) {
          await idle();
          if (!cancelled) modelFor(f, loaded);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [files, summary]);

  return (
    <div ref={wrapRef} className="relative shrink-0 border-l border-border" style={{ width: MINIMAP_WIDTH }}>
      <canvas ref={canvasRef} className="absolute inset-0 cursor-default" aria-label="Diff overview: click or drag to scroll" />
    </div>
  );
}

/** First index with tops[i] >= v. */
function lowerBound(tops: Float32Array, v: number): number {
  let lo = 0;
  let hi = tops.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tops[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
