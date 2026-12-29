// The desktop backend streams on-device dictation into the active text box.

import { create } from 'zustand';
import { getApi, isTauri } from '../api/tauri';

interface Target {
  el: HTMLTextAreaElement;
  before: string;
  after: string;
}

interface VoiceState {
  /** The textarea being dictated into, if any. */
  active: HTMLTextAreaElement | null;
  error: string | null;
}

export const useVoice = create<VoiceState>(() => ({ active: null, error: null }));

let target: Target | null = null;
let listening = false;

/** Set a React-controlled textarea's value so its onChange fires. */
function setValue(el: HTMLTextAreaElement, value: string, caret: number) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.setSelectionRange(caret, caret);
}

function write(text: string) {
  if (!target || !target.el.isConnected) return;
  const t = text.trim();
  const sep = t && target.before && !/\s$/.test(target.before) ? ' ' : '';
  const inserted = sep + t;
  setValue(target.el, target.before + inserted + target.after, target.before.length + inserted.length);
}

function finish(error: string | null) {
  listening = false;
  target = null;
  useVoice.setState({ active: null, error });
}

let subscribePromise: Promise<void> | null = null;
function subscribe(): Promise<void> {
  if (!subscribePromise) {
    subscribePromise = getApi()
      .then((api) =>
        api.onDictation((e) => {
          if (e.text != null) write(e.text);
          if (e.ended) finish(e.error);
        }),
      )
      .then(() => undefined)
      .catch((e) => {
        subscribePromise = null;
        throw e;
      });
  }
  return subscribePromise;
}

export async function startVoice(el: HTMLTextAreaElement) {
  if (!isTauri) {
    finish('On-device dictation is available in the EasyDiff desktop app.');
    return;
  }
  if (listening) await stopVoice();
  el.focus();
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  target = { el, before: el.value.slice(0, start), after: el.value.slice(end) };
  listening = true;
  useVoice.setState({ active: el, error: null });

  try {
    await subscribe();
    await (await getApi()).startDictation();
  } catch (e) {
    finish(String(e));
  }
}

export async function stopVoice() {
  if (!listening) return;
  await (await getApi()).stopDictation();
  // The final result and the "ended" event arrive asynchronously.
}
