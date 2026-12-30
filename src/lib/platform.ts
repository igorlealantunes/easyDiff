/** The desktop app runs in the system webview, so its user agent names the OS. */
export const isMac = /Mac/.test(globalThis.navigator?.userAgent ?? '');

const NAMES: Record<string, string> = { '⌘': 'Ctrl', '⇧': 'Shift', '↵': 'Enter' };

/** Label for a shortcut written with Mac symbols: `⌘⇧C` on a Mac, `Ctrl+Shift+C` elsewhere. */
export function shortcut(keys: string, mac = isMac): string {
  return mac ? keys : [...keys].map((k) => NAMES[k] ?? k).join('+');
}
