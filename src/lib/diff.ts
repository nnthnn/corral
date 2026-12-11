import type { Worktree } from "../types";
import { loadFileView } from "./files";

/** Opens `path` in the center File tab and loads whichever body it gets.
 * This is the single entry point for both the Changes list and the Files
 * tree — they differ only in which right-hand panel highlights the row. */
export function openFileView(wt: Worktree, path: string): Promise<void> {
  return loadFileView(wt, path, "auto");
}

/** Opens `path`'s *diff* in the center File tab. Kept separate from
 * `openFileView` for callers that already know the file has text changes
 * (tests that exercise a diff directly). */
export async function openDiff(wt: Worktree, path: string): Promise<void> {
  await loadFileView(wt, path, "diff");
}
