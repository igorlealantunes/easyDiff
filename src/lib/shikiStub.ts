// Imports for the inactive highlighter resolve here to keep its language chunks out of the bundle.

const disabled = () => {
  throw new Error('This highlighter is disabled in EasyDiff');
};

export const bundledLanguages: Record<string, never> = {};
export const themes: Record<string, unknown> = { getTheme: () => undefined };
export const INITIAL = null;
export const EncodedTokenMetadata = {};
export const createCssVariablesTheme = disabled;
export const createHighlighterCore = disabled;
export const createOnigurumaEngine = disabled;
export const createJavaScriptRegexEngine = disabled;
export default {};
