import type { ChangedFile } from "../types";

/** +added/-removed line-count stat for one changed file — omits a zero
 * side, same convention as the sidebar's diff indicator. */
export function ChangeStat({
  file,
}: {
  file: Pick<ChangedFile, "added" | "removed">;
}) {
  return (
    <>
      {file.added > 0 && <span className="stat-add">+{file.added}</span>}
      {file.removed > 0 && <span className="stat-del">-{file.removed}</span>}
    </>
  );
}
