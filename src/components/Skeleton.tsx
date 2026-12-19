import clsx from "clsx";
import type { ReactNode } from "react";
import styles from "./Skeleton.module.css";

/** A shimmering placeholder bar for content that's still landing from `gh`.
 * Widths are inline so one bar can stand in for a line of different lengths
 * without the page reserving exact space for text it doesn't have yet. */
export function SkeletonLine({
  width = "100%",
  className,
}: {
  width?: string;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={clsx(styles.line, className)}
      style={{ width }}
    />
  );
}

/** One shared breath for a stack of placeholder rows. Several independently
 * pulsing bars shimmering out of phase read as flicker; inside a group the
 * bars hold still and the group pulses as a unit. `aria-busy` marks the slot
 * for assistive tech (and gives tests a hook to find the placeholders). */
export function SkeletonGroup({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span aria-busy="true" className={clsx(styles.group, className)}>
      {children}
    </span>
  );
}
