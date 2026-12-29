// Diff renderer setup: theme, worker pool (highlights backend only), and the
// shared options every diff component uses.

import type { ReactNode } from 'react';
import { registerCustomTheme, type FileDiffOptions, type VirtualFileMetrics } from '@pierre/diffs';
import { WorkerPoolContextProvider } from '@pierre/diffs/react';
import WorkerUrl from '@pierre/diffs/worker/worker.js?worker&url';

export const THEME = { dark: 'easydiff-dark', light: 'easydiff-light' };
export const HIGHLIGHTER = 'highlights' as const;

// Register themes in the format required by the active highlighter.
// Registered once per page: a hot reload re-runs this module, and registering
// again is an error.
const registered = globalThis as { __easydiffThemes?: boolean };
if (!registered.__easydiffThemes) {
  registered.__easydiffThemes = true;
  registerCustomTheme(THEME.dark, () => import('../theme/easydiff-dark.json'), 'zed');
  registerCustomTheme(THEME.light, () => import('../theme/easydiff-light.json'), 'zed');
}

function workerFactory(): Worker {
  return new Worker(WorkerUrl, { type: 'module' });
}

const poolOptions = { workerFactory };
const highlighterOptions = {
  theme: THEME,
  preferredHighlighter: HIGHLIGHTER,
  lineDiffType: 'word-alt' as const,
};

export function DiffsProvider({ children }: { children: ReactNode }) {
  return (
    <WorkerPoolContextProvider poolOptions={poolOptions} highlighterOptions={highlighterOptions}>
      {children}
    </WorkerPoolContextProvider>
  );
}

import { LINE_HEIGHT, SEPARATOR_HEIGHT } from './metrics';
export { LINE_HEIGHT, SEPARATOR_HEIGHT };

export const METRICS: VirtualFileMetrics = {
  hunkLineCount: 50,
  lineHeight: LINE_HEIGHT,
  diffHeaderHeight: 0,
  hunkSeparatorHeight: SEPARATOR_HEIGHT,
  spacing: 8,
};

// Section 6 palette, applied inside the diff's shadow DOM.
// Changed rows: full-row tint, gutter tint, 4px accent bar, accent line numbers.
// Colours come from the app's theme variables (they inherit into the shadow
// DOM), so dark/light switches without re-rendering.
const UNSAFE_CSS = /* css */ `
  /* The app disables text selection; code must stay selectable so snippets can be
     copied. Line numbers, separators and +/- markers stay out of the selection. */
  [data-code] {
    -webkit-user-select: text;
    user-select: text;
    cursor: text;
  }
  /* The webview paints a selection only as tall as the text (12px in a 21.6px row),
     leaving gaps between lines. A zero-width strut in a larger font, with no
     line height, makes the band fill the row without changing its height.
     It goes first: after the newline of an empty line it would add a line. */
  [data-content] [data-line]:not([data-merge-conflict]):not([data-no-newline])::before {
    content: '\\200b';
    font-size: 18px;
    line-height: 0;
  }
  [data-column-number],
  [data-gutter-buffer],
  [data-content-buffer],
  [data-separator-wrapper],
  [data-separator-content] {
    -webkit-user-select: none;
    user-select: none;
    cursor: default;
  }
  :host, [data-diffs] {
    --diffs-bg: var(--bg);
    --diffs-fg-number: var(--text-muted);
    --diffs-bg-selection-override: var(--selection);
    --diffs-bg-selection-number-override: var(--selection-number);
  }
  [data-line][data-line-type='change-addition'],
  [data-no-newline][data-line-type='change-addition'] {
    background-color: var(--add-row);
  }
  [data-line][data-line-type='change-deletion'],
  [data-no-newline][data-line-type='change-deletion'] {
    background-color: var(--del-row);
  }
  [data-column-number],
  [data-gutter-buffer] {
    color: var(--text-muted);
    background-color: var(--bg);
  }
  [data-column-number][data-line-type='change-addition'],
  [data-gutter-buffer][data-line-type='change-addition'] {
    background-color: var(--add-gutter);
    color: var(--add-accent);
    box-shadow: inset 4px 0 0 var(--add-accent);
  }
  [data-column-number][data-line-type='change-deletion'],
  [data-gutter-buffer][data-line-type='change-deletion'] {
    background-color: var(--del-gutter);
    color: var(--del-accent);
    box-shadow: inset 4px 0 0 var(--del-accent);
  }
  [data-line-type='change-addition'] [data-diff-span] {
    background-color: var(--add-word);
  }
  [data-line-type='change-deletion'] [data-diff-span] {
    background-color: var(--del-word);
  }
  [data-separator='line-info'],
  [data-separator='line-info-basic'],
  [data-separator='simple'],
  [data-separator='metadata'] {
    background-color: var(--collapsed-bg);
  }
  [data-separator-wrapper] {
    background-color: var(--collapsed-bg);
    color: var(--text-muted);
  }
  [data-separator-content] {
    font-size: 12px;
  }
  [data-expand-button], [data-expand-all-button] {
    color: var(--text-muted);
  }
  [data-expand-button]:hover, [data-expand-all-button]:hover {
    color: var(--text);
  }
  /* Gutter "+" (comment) button: high contrast, rounded. */
  [data-utility-button] {
    background-color: var(--text);
    color: var(--bg);
    border-radius: 6px;
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.3);
    transition: transform 120ms ease;
  }
  [data-utility-button]:hover {
    transform: scale(1.08);
  }
  /* Other occurrences of the selected term, and content search matches (lib/highlight.ts). */
  ::highlight(easydiff-same) {
    background-color: var(--same-term);
  }
  ::highlight(easydiff-search) {
    background-color: var(--search-hit);
  }
  /* Annotations (comment boxes) sit on the app background. */
  [data-line-annotation] {
    background-color: var(--bg);
  }
`;

export const BASE_OPTIONS: FileDiffOptions<unknown, unknown> = {
  theme: THEME,
  themeType: 'dark',
  preferredHighlighter: HIGHLIGHTER,
  diffStyle: 'unified',
  diffIndicators: 'none',
  disableFileHeader: true,
  hunkSeparators: 'line-info',
  expansionLineCount: 20,
  overflow: 'scroll',
  lineDiffType: 'word-alt',
  lineHoverHighlight: 'both',
  unsafeCSS: UNSAFE_CSS,
};
