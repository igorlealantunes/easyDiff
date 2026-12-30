import { ChevronsDownUp, ChevronsUpDown, TextSearch, X } from 'lucide-react';
import { useMemo } from 'react';
import { shortcut } from '../lib/platform';
import { chipKeyFor, extChips, focusedGroup, subChips, subgroupRules, type ExtChip } from '../lib/settings';
import { useStore } from '../state/store';

/** Above the diff: file-type filter chips, and collapse / expand all. */
export function DiffToolbar({ shown }: { shown: number }) {
  const summary = useStore((s) => s.summary);
  const groups = useStore((s) => s.settings.extension_groups);
  const extFilter = useStore((s) => s.extFilter);
  const toggleExt = useStore((s) => s.toggleExt);
  const clearExt = useStore((s) => s.clearExt);
  const collapseAll = useStore((s) => s.collapseAll);
  const expandAll = useStore((s) => s.expandAll);
  const anyCollapsed = useStore((s) => Object.values(s.collapsed).some(Boolean));
  const total = summary?.files.length ?? 0;
  const chips = useMemo(() => extChips(summary?.files ?? [], groups), [summary, groups]);

  return (
    <>
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border px-3">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
          {chips.length > 1 && (
            <>
              <Chip active={extFilter.length === 0} onClick={clearExt} title="Show all file types">
                All
              </Chip>
              {chips.map((c) => (
                <CountChip
                  key={c.key}
                  chip={c}
                  active={extFilter.includes(c.key)}
                  onClick={(e) => toggleExt(c.key, !(e.metaKey || e.ctrlKey))}
                  title={
                    c.key in groups
                      ? `${groups[c.key].map((x) => `.${x}`).join(' ')}. Click: only these. ${shortcut('⌘')}-click: add to the selection.`
                      : `Click: only these. ${shortcut('⌘')}-click: add to the selection. Group extensions in settings (${shortcut('⌘,')}).`
                  }
                />
              ))}
            </>
          )}
          {shown !== total && <span className="ml-1 shrink-0 text-[12px] text-muted tabular-nums">{shown} of {total} files</span>}
        </div>
        <SearchBox />
        <ToolButton onClick={collapseAll} title="Collapse all files">
          <ChevronsDownUp size={14} /> Collapse all
        </ToolButton>
        <ToolButton onClick={expandAll} title="Expand all files" disabled={!anyCollapsed}>
          <ChevronsUpDown size={14} /> Expand all
        </ToolButton>
      </div>
      <SubgroupBar />
    </>
  );
}

/** Content search over the changed lines (⌘F). */
function SearchBox() {
  const search = useStore((s) => s.search);
  const setSearch = useStore((s) => s.setSearch);
  const progress = useStore((s) => s.searchProgress);

  return (
    <label
      className="flex h-7 w-60 shrink-0 items-center gap-1.5 rounded-md bg-surface pl-2 pr-1 text-muted focus-within:ring-1 focus-within:ring-input-focus"
      title={`Files whose changed lines contain this text (${shortcut('⌘F')}). Lowercase ignores case; any capital makes it exact.`}
    >
      <TextSearch size={14} className="shrink-0" />
      <input
        id="content-search"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && (e.currentTarget.blur(), setSearch(''))}
        placeholder="Search changes"
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        className="min-w-0 flex-1 bg-transparent font-mono text-[12px] text-text outline-none placeholder:font-sans placeholder:text-[12.5px] placeholder:text-muted"
      />
      {progress && (
        <span className="shrink-0 text-[11px] tabular-nums">
          {progress.done}/{progress.total}
        </span>
      )}
      {search && (
        <button
          type="button"
          onClick={() => setSearch('')}
          title="Clear the search (Esc)"
          className="flex size-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-surface-hover hover:text-text"
        >
          <X size={13} />
        </button>
      )}
    </label>
  );
}

/** Second row when one group with subgroups is selected: Tests, Controllers, …, Other. */
function SubgroupBar() {
  const summary = useStore((s) => s.summary);
  const settings = useStore((s) => s.settings);
  const extFilter = useStore((s) => s.extFilter);
  const subFilter = useStore((s) => s.subFilter);
  const toggleSub = useStore((s) => s.toggleSub);
  const clearSub = useStore((s) => s.clearSub);
  const files = summary?.files ?? [];
  const group = focusedGroup(files, extFilter, settings.extension_groups);
  const rules = subgroupRules(group, settings);
  const chips = useMemo(
    () => (rules ? subChips(files.filter((f) => chipKeyFor(f.path, settings.extension_groups) === group), rules) : []),
    [files, rules, settings.extension_groups, group],
  );
  if (chips.length < 2 && !subFilter.length) return null;

  return (
    <div className="flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-3 [scrollbar-width:none]">
      <Chip active={subFilter.length === 0} onClick={clearSub} title={`All ${group} files`}>
        All
      </Chip>
      {chips.map((c) => (
        <CountChip
          key={c.key}
          chip={c}
          active={subFilter.includes(c.key)}
          onClick={(e) => toggleSub(c.key, !(e.metaKey || e.ctrlKey))}
          title={
            rules![c.key]?.length
              ? `${rules![c.key].join('  ')}. Click: only these. ${shortcut('⌘')}-click: add to the selection. Edit in settings (${shortcut('⌘,')}).`
              : `${group} files no subgroup matches. Click: only these. ${shortcut('⌘')}-click: add to the selection.`
          }
        />
      ))}
    </div>
  );
}

/** A chip with its file count and added / removed lines. */
function CountChip({ chip, active, onClick, title }: { chip: ExtChip; active: boolean; onClick: (e: React.MouseEvent) => void; title: string }) {
  return (
    <Chip active={active} onClick={onClick} title={title}>
      {chip.label}
      <span className="tabular-nums opacity-60">{chip.count}</span>
      <span className="font-mono text-[11.5px] tabular-nums">
        <span className={active ? '' : 'text-add'}>+{chip.additions}</span>{' '}
        <span className={active ? '' : 'text-del-count'}>-{chip.deletions}</span>
      </span>
    </Chip>
  );
}

function Chip({ active, onClick, title, children }: { active: boolean; onClick: (e: React.MouseEvent) => void; title: string; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={`flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] transition-colors ${
        active ? 'bg-text text-bg' : 'bg-surface text-text hover:bg-surface-hover'
      }`}
    >
      {children}
    </button>
  );
}

function ToolButton({ onClick, title, disabled, children }: { onClick: () => void; title: string; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      title={title}
      disabled={disabled}
      className="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12.5px] text-muted transition-colors hover:bg-surface hover:text-text disabled:opacity-40 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}
