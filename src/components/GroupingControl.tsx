import { SlidersHorizontal } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { captureGaps, formatDuration, MAX_GAP_MS, MIN_GAP_MS } from '../lib/steps';
import { useStore } from '../state/store';

// Log-scale slider over 30 s – 60 min.
const SLIDER_MAX = 1000;
const toSlider = (ms: number) => Math.round((Math.log(ms / MIN_GAP_MS) / Math.log(MAX_GAP_MS / MIN_GAP_MS)) * SLIDER_MAX);
const fromSlider = (v: number) => {
  const ms = MIN_GAP_MS * Math.pow(MAX_GAP_MS / MIN_GAP_MS, v / SLIDER_MAX);
  // Round to friendly values: 5 s under 2 min, 15 s under 10 min, then 1 min.
  const step = ms < 120_000 ? 5_000 : ms < 600_000 ? 15_000 : 60_000;
  return Math.round(ms / step) * step;
};

/** "Split after [5 min] quiet": slider + Auto toggle, regrouping steps live. */
export function GroupingControl() {
  const snapshots = useStore((s) => s.snapshots);
  const gapMs = useStore((s) => s.gapMs);
  const groupGapMs = useStore((s) => s.groupGapMs);
  const steps = useStore((s) => s.steps);
  const setGroupGap = useStore((s) => s.setGroupGap);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const auto = groupGapMs === null;

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc);
    };
  }, [open]);

  // Gap ticks on the same log scale, so you can see where the threshold cuts.
  const ticks = useMemo(
    () =>
      captureGaps(snapshots)
        .filter((g) => g >= 1000)
        .map((g) => Math.min(SLIDER_MAX, Math.max(0, toSlider(Math.max(g, MIN_GAP_MS / 8)))) / SLIDER_MAX),
    [snapshots],
  );
  const pos = toSlider(gapMs) / SLIDER_MAX;

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        title="How steps are split"
        className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-muted transition-colors hover:bg-surface hover:text-text"
      >
        <SlidersHorizontal size={12} />
        {formatDuration(gapMs)}
        {auto && <span className="text-[10.5px] opacity-70">auto</span>}
      </button>
      {open && (
        <div className="popover absolute bottom-8 left-0 z-50 w-[300px] rounded-[10px] bg-popover p-3.5 text-[13px]">
          <div className="mb-0.5 flex items-baseline justify-between">
            <span className="font-medium">Split steps after</span>
            <span className="font-mono text-[12.5px] tabular-nums">{formatDuration(gapMs)} quiet</span>
          </div>
          <div className="mb-3 text-[12px] leading-snug text-muted">
            A pause this long between edits starts a new step. Agent checkpoints always do.
          </div>

          <div className="relative h-4">
            {/* Gaps between captures: left = short (agent working), right = long (pauses). */}
            {ticks.map((t, i) => (
              <span
                key={i}
                className={`absolute top-0.5 h-3 w-px ${t >= pos ? 'bg-text' : 'bg-input-focus'}`}
                style={{ left: `${t * 100}%` }}
              />
            ))}
          </div>
          <input
            type="range"
            min={0}
            max={SLIDER_MAX}
            value={toSlider(gapMs)}
            onChange={(e) => setGroupGap(fromSlider(Number(e.target.value)))}
            className="w-full accent-[var(--text)]"
            aria-label="Quiet gap that splits steps"
          />
          <div className="flex justify-between text-[11px] text-muted">
            <span>30s</span>
            <span>5 min</span>
            <span>60 min</span>
          </div>

          <div className="mt-3 flex items-center justify-between">
            <span className="text-[12.5px] text-muted">
              <span className="font-medium text-text tabular-nums">{steps.length}</span> {steps.length === 1 ? 'step' : 'steps'}
            </span>
            <label className="flex items-center gap-2 text-[12.5px]">
              <span className={auto ? 'text-text' : 'text-muted'}>Auto</span>
              <button
                role="switch"
                aria-checked={auto}
                onClick={() => setGroupGap(auto ? gapMs : null)}
                className={`relative h-[18px] w-8 rounded-full transition-colors ${auto ? 'bg-add' : 'bg-input-focus'}`}
              >
                <span className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white transition-all ${auto ? 'left-[16px]' : 'left-[2px]'}`} />
              </button>
            </label>
          </div>
        </div>
      )}
    </div>
  );
}
