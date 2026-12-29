// Voice input through the OS. In the app, Apple's Speech framework does the
// recognition (src-tauri/src/dictation.rs) and streams text back; in a plain
// browser we use the Web Speech API if there is one. Either way the words go
// live into the text box at the caret, replacing the previous partial result.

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
let webRec: { stop(): void } | null = null;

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
  webRec = null;
  useVoice.setState({ active: null, error });
}

let subscribePromise: Promise<void> | null = null;
function subscribe(): Promise<void> {
  if (!isTauri) return Promise.resolve();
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
  if (listening) await stopVoice();
  el.focus();
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  target = { el, before: el.value.slice(0, start), after: el.value.slice(end) };
  listening = true;
  useVoice.setState({ active: el, error: null });

  if (isTauri) {
    try {
      // Without the listener the words would never arrive: don't start the microphone.
      await subscribe();
      await (await getApi()).startDictation();
    } catch (e) {
      finish(String(e));
    }
    return;
  }

  const w = window as unknown as Record<string, unknown>;
  const Ctor = (w.SpeechRecognition ?? w.webkitSpeechRecognition) as (new () => WebRecognition) | undefined;
  if (!Ctor) return finish('Voice input needs the EasyDiff app (or a browser with speech recognition).');
  const r = new Ctor();
  r.lang = navigator.language;
  r.interimResults = true;
  r.continuous = true;
  r.onresult = (e) => {
    let text = '';
    for (let i = 0; i < e.results.length; i++) text += e.results[i][0].transcript;
    write(text);
  };
  r.onend = () => finish(null);
  r.onerror = (e) => e.error !== 'aborted' && finish(`Voice input: ${e.error}`);
  webRec = r;
  r.start();
}

export async function stopVoice() {
  if (!listening) return;
  if (isTauri) await (await getApi()).stopDictation();
  else webRec?.stop();
  // The final result and the "ended" event arrive asynchronously.
}

type WebRecognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start(): void;
  stop(): void;
  onresult: ((e: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
};
