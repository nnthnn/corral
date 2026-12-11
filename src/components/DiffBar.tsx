import clsx from "clsx";

/** How many segments the bar is drawn with. GitHub uses five; matching it
 * keeps the same bar legible next to the same numbers. */
const SEGMENTS = 5;

/** The green/red proportions a `DiffBar` renders, as whole segments.
 *
 * Split by *line count*, then rounded so every segment is one or the other —
 * `segments` always sums to `SEGMENTS` whenever there is any change at all.
 * A side with at least one line but fewer than half a segment still gets one,
 * so a 1-line deletion next to 400 additions doesn't vanish entirely (that
 * would read as "no deletions"). */
export function diffSegments(
  added: number,
  removed: number,
): { green: number; red: number } {
  const total = added + removed;
  if (total <= 0) return { green: 0, red: 0 };
  const rawGreen = (added / total) * SEGMENTS;
  let green = Math.round(rawGreen);
  if (added > 0) green = Math.max(green, 1);
  if (removed > 0) green = Math.min(green, SEGMENTS - 1);
  green = Math.min(Math.max(green, 0), SEGMENTS);
  return { green, red: SEGMENTS - green };
}

/** A small row of squares showing the added/removed split of a diff — a
 * glanceable version of the `+N −M` numbers beside it. Purely decorative, so
 * it is `aria-hidden`: the numbers are the accessible representation, and a
 * screen reader announcing five coloured squares says nothing useful. */
export function DiffBar({
  added,
  removed,
  className,
}: {
  added: number;
  removed: number;
  className?: string;
}) {
  const { green, red } = diffSegments(added, removed);
  if (green + red === 0) return null;
  return (
    <span
      aria-hidden="true"
      className={clsx("inline-flex shrink-0 items-center gap-0.5", className)}
    >
      {Array.from({ length: SEGMENTS }, (_, i) => (
        <span
          // The segments have no identity beyond their position: they're a
          // fixed run of squares re-coloured in place, never reordered.
          // biome-ignore lint/suspicious/noArrayIndexKey: static decorative segments
          key={i}
          className={clsx(
            "block size-2 rounded-[2px]",
            i < green ? "bg-success" : "bg-danger",
          )}
        />
      ))}
    </span>
  );
}
