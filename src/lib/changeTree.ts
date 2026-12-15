import type { ChangedFile } from "../types";

/** A folder in the Changes tree. `label` may span several path segments
 * (`decks/wick/fonts`): a folder whose only child is one folder is merged
 * into it, so a deep but narrow tree doesn't cost a row per level. */
export interface ChangeDir {
  kind: "dir";
  /** Full path of the (last merged) folder, without a trailing slash: the
   * key its open/closed state is stored under. */
  path: string;
  label: string;
  /** Changed files anywhere under this folder, and their line totals. */
  count: number;
  added: number;
  removed: number;
  children: ChangeNode[];
}

export interface ChangeFile {
  kind: "file";
  file: ChangedFile;
  /** The file's own name, its folder being the row above. */
  name: string;
}

export type ChangeNode = ChangeDir | ChangeFile;

/** Builds the folder tree for one group of changed files. Folders come
 * before files at each level, each sorted by name, the way a file browser
 * lists them. A rename is placed by its new path. */
export function buildChangeTree(files: ChangedFile[]): ChangeNode[] {
  type Draft = {
    dirs: Map<string, Draft>;
    files: ChangeFile[];
  };
  const root: Draft = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    const name = parts.pop() ?? file.path;
    let at = root;
    for (const part of parts) {
      let next = at.dirs.get(part);
      if (!next) {
        next = { dirs: new Map(), files: [] };
        at.dirs.set(part, next);
      }
      at = next;
    }
    at.files.push({ kind: "file", file, name });
  }

  const byName = (a: string, b: string) =>
    a.localeCompare(b, undefined, { numeric: true });

  function finish(draft: Draft, prefix: string): ChangeNode[] {
    const dirs = [...draft.dirs.entries()]
      .sort(([a], [b]) => byName(a, b))
      .map(([name, child]) => {
        let label = name;
        let path = prefix ? `${prefix}/${name}` : name;
        let node = child;
        // Merge a chain of folders that each hold just one folder.
        while (node.files.length === 0 && node.dirs.size === 1) {
          const [[next, only]] = [...node.dirs.entries()];
          label = `${label}/${next}`;
          path = `${path}/${next}`;
          node = only;
        }
        const children = finish(node, path);
        const totals = sum(children);
        return {
          kind: "dir" as const,
          path,
          label,
          ...totals,
          children,
        };
      });
    const files = [...draft.files].sort((a, b) => byName(a.name, b.name));
    return [...dirs, ...files];
  }

  return finish(root, "");
}

function sum(nodes: ChangeNode[]): {
  count: number;
  added: number;
  removed: number;
} {
  let count = 0;
  let added = 0;
  let removed = 0;
  for (const n of nodes) {
    if (n.kind === "dir") {
      count += n.count;
      added += n.added;
      removed += n.removed;
    } else {
      count++;
      added += n.file.added;
      removed += n.file.removed;
    }
  }
  return { count, added, removed };
}
