import { expect, test } from 'bun:test';
import { DEFAULT_SETTINGS, chipKeyFor, extChips, focusedGroup, matchesGlob, parseSettings, pruneFilters, subChips, subgroupOf, subgroupRules, visibleFiles } from '../src/lib/settings';

const G = DEFAULT_SETTINGS.extension_groups;
const files = ['app/Jobs/A.php', 'app/B.php', 'src/x.ts', 'src/y.jsx', 'src/lib.rs', 'src/app.zig', 'Makefile', 'README.md'].map((path) => ({ path }));

test('JS and TS share a group; unknown extensions get their own chip', () => {
  expect(chipKeyFor('src/a.TSX', G)).toBe('JS/TS');
  expect(chipKeyFor('src/lib.rs', G)).toBe('Rust');
  expect(chipKeyFor('src/app.zig', G)).toBe('.zig');
  expect(chipKeyFor('Makefile', G)).toBe('(no extension)');
  expect(extChips(files, G).map((c) => `${c.key}:${c.count}`)).toEqual(['PHP:2', 'JS/TS:2', 'Rust:1', 'Docs:1', '(no extension):1', '.zig:1']);
});

test('filters by chips and text together', () => {
  expect(visibleFiles(files, '', ['PHP'], G).map((f) => f.path)).toEqual(['app/Jobs/A.php', 'app/B.php']);
  expect(visibleFiles(files, 'jobs', ['PHP', 'JS/TS'], G).map((f) => f.path)).toEqual(['app/Jobs/A.php']);
  expect(visibleFiles(files, '', [], G).length).toBe(files.length);
});

test('custom groups from settings', () => {
  const groups = { Backend: ['php', 'rs'] };
  expect(extChips(files, groups).map((c) => c.key)[0]).toBe('Backend');
  expect(visibleFiles(files, '', ['Backend'], groups).length).toBe(3);
});

test('globs: ** spans folders, * stays in a name, no slash matches the file name', () => {
  expect(matchesGlob('tests/Unit/ATest.php', '**/tests/**')).toBe(true);
  expect(matchesGlob('examples/notes/tests/Unit/ATest.php', '**/tests/**')).toBe(true);
  expect(matchesGlob('app/contests/A.php', '**/tests/**')).toBe(false);
  expect(matchesGlob('app/Jobs/LatestTest.php', '*Test.php')).toBe(true);
  expect(matchesGlob('src/a/useThing.ts', 'use[A-Z]*.*')).toBe(true);
  expect(matchesGlob('src/a/user.ts', 'use[A-Z]*.*')).toBe(false);
  expect(matchesGlob('a/b.test.ts', '*.test.*')).toBe(true);
  // Pathological / malformed patterns stay fast and never throw.
  expect(matchesGlob('a/'.repeat(50) + 'b', '**/**/**/**/**/**/**/x')).toBe(false);
  expect(matchesGlob('a'.repeat(50) + 'b', '*a*a*a*a*a*a*a*c')).toBe(false);
  expect(matchesGlob('useA.ts', 'use[z-a].ts')).toBe(false);
  expect(matchesGlob('use[z-a].ts', 'use[z-a].ts')).toBe(true);
});

test('subgroups: last match wins, the rest is Other, chips carry line counts', () => {
  const php = DEFAULT_SETTINGS.subgroups.PHP;
  expect(subgroupOf('examples/notes/tests/Feature/Http/Controllers/XTest.php', php)).toBe('Tests');
  expect(subgroupOf('examples/notes/app/Http/Controllers/X.php', php)).toBe('Controllers');
  expect(subgroupOf('examples/notes/app/Eloquent/User.php', php)).toBe('Models');
  expect(subgroupOf('examples/notes/app/Classes/Thing.php', php)).toBe('Other');
  expect(subgroupOf('examples/notes/resources/lang/en/validation.php', php)).toBe('Other');
  expect(subgroupOf('src/containers/foo/__generated__/Q.graphql.js', DEFAULT_SETTINGS.subgroups['JS/TS'])).toBe('Generated');
  const chips = subChips(
    [
      { path: 'app/Http/Controllers/A.php', additions: 3, deletions: 1 },
      { path: 'tests/ATest.php', additions: 5, deletions: 0 },
      { path: 'app/B.php', additions: 2, deletions: 2 },
      { path: 'app/Http/Controllers/C.php', additions: 1, deletions: 4 },
    ],
    php,
  );
  expect(chips.map((c) => `${c.key}:${c.count}:+${c.additions}-${c.deletions}`)).toEqual(['Controllers:2:+4-5', 'Other:1:+2-2', 'Tests:1:+5-0']);
  expect(subChips([{ path: 'a/B.php' }, { path: 'tests/ATest.php' }], { Tests: ['**/tests/**'] }).map((c) => c.key)).toEqual(['Tests', 'Other']);
});

test('subgroup filter applies to the focused group', () => {
  const phpOnly = ['app/Http/Controllers/A.php', 'tests/ATest.php'].map((path) => ({ path }));
  expect(focusedGroup(files, [], G)).toBeNull();
  expect(focusedGroup(phpOnly, [], G)).toBe('PHP');
  expect(focusedGroup(files, ['PHP', 'JS/TS'], G)).toBeNull();
  const rules = subgroupRules('PHP', DEFAULT_SETTINGS);
  expect(visibleFiles(phpOnly, '', [], G, { rules, selected: ['Tests'] }).map((f) => f.path)).toEqual(['tests/ATest.php']);
  expect(subgroupRules('Docs', DEFAULT_SETTINGS)).toBeNull();
});

test('selected chips the diff no longer has fall back to All', () => {
  const js = ['src/a.ts', 'src/components/B.tsx'].map((path) => ({ path }));
  expect(pruneFilters(js, ['PHP'], ['Controllers'], DEFAULT_SETTINGS)).toEqual({ extFilter: [], subFilter: [] });
  expect(pruneFilters(js, ['PHP', 'JS/TS'], [], DEFAULT_SETTINGS)).toEqual({ extFilter: ['JS/TS'], subFilter: [] });
  expect(pruneFilters(js, ['JS/TS'], ['Components', 'Tests'], DEFAULT_SETTINGS)).toEqual({ extFilter: ['JS/TS'], subFilter: ['Components'] });
});

test('mock validator matches the backend rules', () => {
  expect(parseSettings('{"theme":"light"}').theme).toBe('light');
  expect(() => parseSettings('{"themee":"light"}')).toThrow('unknown field');
  expect(() => parseSettings('{"step_split_gap_seconds":5}')).toThrow('between 30 and 3600');
  expect(() => parseSettings('{"extension_groups":{"PHP":[".php"]}}')).toThrow('without the dot');
  expect(() => parseSettings('[]')).toThrow('JSON object');
  expect(() => parseSettings('{"subgroups":{"PHP":{"All":["x"]}}}')).toThrow("can't be a subgroup name");
  expect(() => parseSettings('{"subgroups":{"PHP":{"Other":["x"]}}}')).toThrow('leave it empty');
  expect(() => parseSettings('{"subgroups":{"PHP":{"Tests":["use[z-a]*"]}}}')).toThrow('invalid character range');
  expect(() => parseSettings('{"subgroups":{"PHP":{"Tests":["use[A-Z"]}}}')).toThrow('unclosed');
});

import { buildTree, treeOrder } from '../src/lib/tree';

test('tree merges single-child folders and counts files', () => {
  const t = buildTree(['examples/notes/app/Jobs/A.php', 'examples/notes/app/B.php', 'src/x.ts', 'README.md'].map((path) => ({ path })));
  expect(t.dirs.map((d) => d.name)).toEqual(['examples/notes/app', 'src']);
  expect(t.dirs[0].dirs.map((d) => d.name)).toEqual(['Jobs']);
  expect(t.dirs[0].fileCount).toBe(2);
  expect(t.files.map((f) => f.path)).toEqual(['README.md']);
  expect(treeOrder(t).map((f) => f.path)).toEqual(['examples/notes/app/Jobs/A.php', 'examples/notes/app/B.php', 'src/x.ts', 'README.md']);
});
