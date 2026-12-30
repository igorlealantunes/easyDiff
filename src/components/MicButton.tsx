import { Mic, Square } from 'lucide-react';
import { useEffect, useState, type RefObject } from 'react';
import { isMac } from '../lib/platform';
import { startVoice, stopVoice, useVoice } from '../lib/voice';
import { useStore } from '../state/store';

interface Props {
  target: RefObject<HTMLTextAreaElement | null>;
  className?: string;
}

/** Dictate into a textarea with the OS's speech recognition. Only macOS has it. */
export function MicButton(props: Props) {
  return isMac ? <Dictate {...props} /> : null;
}

/** Click again (or Esc) to stop. */
function Dictate({ target, className = '' }: Props) {
  const active = useVoice((s) => s.active);
  const error = useVoice((s) => s.error);
  const showToast = useStore((s) => s.showToast);
  const listening = !!active && active === target.current;

  // Surface errors (permissions, no microphone, …) once even if multiple MicButtons are mounted.
  useEffect(() => {
    const current = useVoice.getState().error;
    if (error && current === error) {
      useVoice.setState({ error: null });
      showToast(error);
    }
  }, [error, showToast]);

  // Esc in the box stops dictation; closing the box stops it too.
  useEffect(() => {
    const el = target.current;
    if (!listening || !el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        e.preventDefault();
        void stopVoice();
      }
    };
    el.addEventListener('keydown', onKey, true);
    return () => {
      el.removeEventListener('keydown', onKey, true);
      if (!el.isConnected) void stopVoice();
    };
  }, [listening, target]);

  return (
    <button
      type="button"
      // Keep focus (and the caret) in the text box: words go where the caret is.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        const el = target.current;
        if (!el) return;
        void (listening ? stopVoice() : startVoice(el));
      }}
      title={listening ? 'Recording · click to stop (esc)' : 'Dictate'}
      aria-label={listening ? 'Stop recording' : 'Dictate'}
      aria-pressed={listening}
      className={`group flex h-6 items-center gap-1.5 rounded-md px-1.5 text-muted transition-colors hover:bg-surface hover:text-text ${className}`}
    >
      {listening ? (
        <>
          <span className="rec-dot h-1.5 w-1.5 rounded-full bg-del" />
          <Elapsed />
          <Square size={10} strokeWidth={0} className="fill-current" />
        </>
      ) : (
        <Mic size={14} />
      )}
    </button>
  );
}

/** m:ss since recording started. */
function Elapsed() {
  const [start] = useState(() => Date.now());
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, []);
  const s = Math.floor((Date.now() - start) / 1000);
  return <span className="font-mono text-[11px] tabular-nums">{`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`}</span>;
}
