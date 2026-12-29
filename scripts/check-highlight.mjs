// Highlights one sample per language with src/theme/easydiff-dark.json and
// checks that key tokens get the expected palette colours.
// Run: bun scripts/check-highlight.mjs
import { codeToTokens } from '@pierre/highlights';
import { readFileSync } from 'node:fs';

const theme = JSON.parse(readFileSync(new URL('../src/theme/easydiff-dark.json', import.meta.url), 'utf8'));
const C = { variable: '#e8a25c', fn: '#a98bff', keyword: '#f0656f', string: '#9fd08a', comment: '#8b8b8b', type: '#e8a25c', punct: '#c8c8c8', text: '#d4d4d4' };

const samples = {
  php: [`<?php\n// prepare the note\nfunction createSummary(Note $note): string {\n    $name = "draft";\n    return $this->client->create($name);\n}\n`,
    [['// prepare the note', 'comment'], ['function', 'keyword'], ['createSummary', 'fn'], ['Note', 'type'], ['$note', 'variable'], ['"draft"', 'string'], ['return', 'keyword'], ['create', 'fn'], ['{', 'punct']]],
  typescript: [`// debounce\nexport function useDebounce<T>(value: T, delay = 250): T {\n  const label: string = 'x';\n  return value;\n}\n`,
    [['// debounce', 'comment'], ['export', 'keyword'], ['function', 'keyword'], ['useDebounce', 'fn'], ['string', 'type'], ["'x'", 'string'], ['return', 'keyword']]],
  tsx: [`// app\nexport function App({ name }: Props) {\n  return <div className="x">{name}</div>;\n}\n`,
    [['// app', 'comment'], ['function', 'keyword'], ['App', 'fn'], ['Props', 'type'], ['"x"', 'string'], ['return', 'keyword']]],
  go: [`// Package main\npackage main\n\nfunc parse(s string) (int, error) {\n\tmsg := "hello"\n\treturn len(msg), nil\n}\n`,
    [['// Package main', 'comment'], ['package', 'keyword'], ['func', 'keyword'], ['parse', 'fn'], ['"hello"', 'string'], ['return', 'keyword'], ['string', 'type']]],
  python: [`# fetch the user\nclass UserRepo:\n    def find(self, user_id: int) -> str:\n        return "user"\n`,
    [['# fetch the user', 'comment'], ['class', 'keyword'], ['UserRepo', 'type'], ['def', 'keyword'], ['find', 'fn'], ['"user"', 'string'], ['return', 'keyword']]],
  rust: [`// parse a line\npub fn parse_numstat(line: &str) -> Result<u32> {\n    let s = "x";\n    Ok(line.len() as u32)\n}\n`,
    [['// parse a line', 'comment'], ['pub', 'keyword'], ['fn', 'keyword'], ['parse_numstat', 'fn'], ['Result', 'type'], ['"x"', 'string'], ['let', 'keyword'], ['len', 'fn']]],
  json: [`{\n  "name": "easydiff",\n  "private": true,\n  "version": 1\n}\n`,
    [['"easydiff"', 'string'], ['{', 'punct']]],
  yaml: [`# config\nname: easydiff\nport: 1420\nitems:\n  - "a"\n`,
    [['# config', 'comment'], ['"a"', 'string']]],
  markdown: [`# Title\n\nSome *em* and **strong** with \`code\` and [guide](README.md).\n\n- item\n`,
    [['code', 'string']]],
};

let failures = 0;
for (const [lang, [code, expects]] of Object.entries(samples)) {
  const { tokens, fg, bg } = codeToTokens(code, { lang, theme });
  const flat = tokens.flat();
  console.log(`\n== ${lang}  (fg ${fg}, bg ${bg})`);
  console.log(flat.filter((t) => t.content.trim()).map((t) => `${JSON.stringify(t.content)}=${t.color ?? '-'}`).join('  '));
  for (const [text, kind] of expects) {
    const tok = flat.find((t) => t.content.trim() === text || t.content.includes(text));
    const got = (tok?.color ?? fg ?? '').toLowerCase();
    const ok = tok && got === C[kind];
    if (!ok) failures++;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${text} → ${kind} (${C[kind]}), got ${tok ? got : 'no token'}`);
  }
}
console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
