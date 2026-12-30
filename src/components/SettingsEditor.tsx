import { CircleAlert, CircleCheck, ExternalLink, RotateCcw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { getApi, isTauri } from '../api/tauri';
import { shortcut } from '../lib/platform';
import { useStore } from '../state/store';
import { JsonEditor } from './JsonEditor';

const KEYS: [string, string][] = [
  ['theme', '"dark" or "light"'],
  ['show_full_path', 'true / false: repo path instead of its name in the top bar'],
  ['file_view', '"list" or "tree"'],
  ['base_branch', 'branch the Branch view compares against (default "master")'],
  ['step_split_gap_seconds', 'null (automatic) or 30–3600'],
  ['extension_groups', '{ "Group": ["ext", …] }: file-type chips above the diff; [] turns a group off'],
  ['subgroups', '{ "Group": { "Name": ["**/glob/**", …], "Other": [] } }: second-row chips; last match wins; {} turns them off'],
];

/** settings.json in a plain text editor. Saves only when the whole file is valid. */
export function SettingsEditor() {
  const openSettings = useStore((s) => s.openSettings);
  const close = () => openSettings(false);
  const applySettings = useStore((s) => s.applySettings);
  const showToast = useStore((s) => s.showToast);
  const [path, setPath] = useState('');
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(resetTimer.current), []);

  useEffect(() => {
    void getApi()
      .then((api) => api.readSettingsFile())
      .then((f) => {
        setPath(f.path);
        setText(f.text);
        setSaved(f.text);
      });
  }, []);

  // Validate as you type.
  useEffect(() => {
    if (text == null) return;
    const t = setTimeout(async () => {
      try {
        await (await getApi()).checkSettings(text);
        setError(null);
      } catch (e) {
        setError(String(e).replace(/^Error: /, ''));
      }
    }, 200);
    return () => clearTimeout(t);
  }, [text]);

  const dirty = text != null && text !== saved;

  const save = async () => {
    if (text == null) return;
    try {
      const s = await (await getApi()).saveSettingsFile(text);
      applySettings(s);
      setSaved(text);
      showToast('Settings saved');
      close();
    } catch (e) {
      setError(String(e).replace(/^Error: /, ''));
    }
  };

  const reset = async () => {
    if (!confirmReset) {
      setConfirmReset(true);
      clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => setConfirmReset(false), 2500);
      return;
    }
    clearTimeout(resetTimer.current);
    setConfirmReset(false);
    const f = await (await getApi()).resetSettings();
    const s = await (await getApi()).getSettings();
    applySettings(s);
    setText(f.text);
    setSaved(f.text);
    showToast('Settings reset to defaults');
  };

  const openExternally = async () => {
    try {
      await (await getApi()).openSettingsFile();
    } catch (e) {
      showToast(String(e));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-8"
      onMouseDown={(e) => e.target === e.currentTarget && !dirty && close()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') close();
      }}
    >
      <div className="popover flex h-[min(760px,100%)] w-[760px] max-w-full flex-col overflow-hidden rounded-xl bg-popover">
        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
          <span className="text-[14px] font-medium">Settings</span>
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted" title={path}>
            {path}
          </span>
          {isTauri && (
            <button onClick={() => void openExternally()} title="Open settings.json in your text editor; changes load when you come back" className="flex items-center gap-1 rounded-md px-2 py-1 text-[12.5px] text-muted transition-colors hover:bg-surface hover:text-text">
              <ExternalLink size={13} /> Open in editor
            </button>
          )}
          <button onClick={close} title="Close (esc)" className="rounded-md p-1 text-muted transition-colors hover:bg-surface hover:text-text">
            <X size={15} />
          </button>
        </div>

        {/* The editor fills what's left and scrolls inside; the header and footer stay on screen. */}
        <div className="relative min-h-0 flex-1 border-b border-border">
          <div className="absolute inset-0">
            {text != null && <JsonEditor value={text} onChange={setText} onSave={() => !error && void save()} />}
          </div>
        </div>

        <div className={`flex items-start gap-2 px-4 py-2 text-[12.5px] ${error ? 'text-del' : 'text-muted'}`}>
          {error ? <CircleAlert size={14} className="mt-0.5 shrink-0" /> : <CircleCheck size={14} className="mt-0.5 shrink-0 text-add" />}
          <span className="min-w-0 flex-1 break-words">{error ?? (dirty ? `Valid. ${shortcut('⌘S')} to save.` : 'Valid.')}</span>
        </div>

        <details className="max-h-[35%] shrink-0 overflow-y-auto border-t border-border px-4 py-2 text-[12px] text-muted">
          <summary className="cursor-default select-none">Keys</summary>
          <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            {KEYS.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="font-mono text-text">{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </details>

        <div className="flex items-center gap-2 border-t border-border px-4 py-3">
          <button
            onClick={() => void reset()}
            className={`flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] transition-colors ${confirmReset ? 'bg-del text-white' : 'bg-surface text-text hover:bg-surface-hover'}`}
          >
            <RotateCcw size={13} /> {confirmReset ? 'Confirm reset' : 'Reset to defaults'}
          </button>
          <span className="flex-1" />
          <button onClick={close} className="h-8 rounded-lg px-3 text-[13px] text-muted transition-colors hover:bg-surface hover:text-text">
            Cancel
          </button>
          <button
            onClick={() => void save()}
            disabled={!!error || !dirty}
            className="h-8 rounded-lg bg-text px-3.5 text-[13px] font-medium text-bg transition-opacity disabled:opacity-40"
          >
            Save <kbd className="ml-1 text-[11px] opacity-60">{shortcut('⌘S')}</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}
