// Folder tree for the sidebar. Chains of single-child folders are merged
// ("src/lib/generated"), like VS Code's compact folders.

export interface TreeDir<F extends { path: string } = { path: string }> {
  name: string;
  /** Full folder path ('' for the root). */
  path: string;
  dirs: TreeDir<F>[];
  files: F[];
  fileCount: number;
}

interface BuildNode<F extends { path: string }> {
  name: string;
  path: string;
  children: Map<string, BuildNode<F>>;
  files: F[];
}

export function buildTree<F extends { path: string }>(files: F[]): TreeDir<F> {
  const root: BuildNode<F> = { name: '', path: '', children: new Map(), files: [] };
  for (const f of files) {
    const p = f.path;
    let dir = root;
    let start = 0;
    for (let slash = p.indexOf('/'); slash >= 0; slash = p.indexOf('/', start)) {
      const seg = p.slice(start, slash);
      let next = dir.children.get(seg);
      if (!next) {
        next = { name: seg, path: p.slice(0, slash), children: new Map(), files: [] };
        dir.children.set(seg, next);
      }
      dir = next;
      start = slash + 1;
    }
    dir.files.push(f);
  }
  const finish = (node: BuildNode<F>): TreeDir<F> => {
    const dirs: TreeDir<F>[] = [];
    for (const child of node.children.values()) {
      let c = finish(child);
      // Merge a folder whose only child is a folder.
      while (c.files.length === 0 && c.dirs.length === 1) {
        const only = c.dirs[0];
        c = { ...only, name: `${c.name}/${only.name}` };
      }
      dirs.push(c);
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    node.files.sort((a, b) => a.path.localeCompare(b.path));
    let fileCount = node.files.length;
    for (const d of dirs) fileCount += d.fileCount;
    return { name: node.name, path: node.path, dirs, files: node.files, fileCount };
  };
  return finish(root);
}

/** Files in the order the tree shows them (folders first, then files). */
export function treeOrder<F extends { path: string }>(d: TreeDir<F>): F[] {
  const out: F[] = [];
  const walk = (node: TreeDir<F>) => {
    for (const c of node.dirs) walk(c);
    for (const f of node.files) out.push(f);
  };
  walk(d);
  return out;
}
