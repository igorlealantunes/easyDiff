import { useCallback, useState } from 'react';

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** A panel width that survives restarts. */
export function usePanelWidth(key: string, initial: number, min: number, max: number) {
  const storageKey = `easydiff.width.${key}`;
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(storageKey));
    return saved ? clamp(saved, min, max) : initial;
  });
  const set = useCallback(
    (w: number) => {
      const v = clamp(Math.round(w), min, max);
      setWidth(v);
      localStorage.setItem(storageKey, String(v));
    },
    [storageKey, min, max],
  );
  return { width, setWidth: set, reset: () => set(initial) };
}

/**
 * A thin drag strip on a panel's edge. `edge` is the side of the panel it sits
 * on: dragging away from the panel widens it. Double-click restores the default.
 */
export function ResizeHandle({ edge, width, onResize, onReset }: { edge: 'left' | 'right'; width: number; onResize: (w: number) => void; onReset: () => void }) {
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = width;
    let frame = 0;
    setDragging(true);
    document.documentElement.classList.add('resizing');
    const move = (ev: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => onResize(startW + (edge === 'right' ? ev.clientX - startX : startX - ev.clientX)));
    };
    const up = () => {
      cancelAnimationFrame(frame);
      setDragging(false);
      document.documentElement.classList.remove('resizing');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      title="Drag to resize · double-click to reset"
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      className={`group absolute inset-y-0 z-20 w-[7px] cursor-col-resize ${edge === 'right' ? '-right-[4px]' : '-left-[4px]'}`}
    >
      <div
        className={`mx-auto h-full w-px transition-colors ${dragging ? 'bg-input-focus' : 'bg-transparent group-hover:bg-input-focus'}`}
      />
    </div>
  );
}
