import type { Worktree } from "../types";
import { loadFileView } from "./files";

/** Opens `path` in the center File tab and loads whichever body it gets.
 * This is the entry point for the *Changes* list: a file with text changes
 * gets its diff, an image or untracked file gets its preview. The Files tree
 * deliberately does not go through here — it wants contents, not changes, and
 * calls `openFile(wt, path, "preview")` from `lib/files.ts` instead. */
export function openFileView(wt: Worktree, path: string): Promise<void> {
  return loadFileView(wt, path, "auto");
}

/** Opens `path`'s *diff* in the center File tab. Kept separate from
 * `openFileView` for callers that already know the file has text changes
 * (tests that exercise a diff directly). */
export async function openDiff(wt: Worktree, path: string): Promise<void> {
  await loadFileView(wt, path, "diff");
}
