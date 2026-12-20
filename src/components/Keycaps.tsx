import clsx from "clsx";

/** Keys drawn as keycaps, one cap per entry. The palette shows its hints
 * muted beside a command; the shortcuts sheet, where the keys are the
 * content, passes `strong`. */
export function Keycaps({
  keys,
  strong,
}: {
  keys: string[];
  strong?: boolean;
}) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      {keys.map((k, i) => (
        <kbd
          // A chord could repeat a cap (none does yet); the index keeps keys
          // unique, and caps never reorder within one chord.
          // biome-ignore lint/suspicious/noArrayIndexKey: see above
          key={`${k}-${i}`}
          className={clsx(
            "inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-sm border border-border px-1 font-mono text-label",
            strong ? "bg-surface-2 text-text" : "bg-bg text-muted",
          )}
        >
          {k}
        </kbd>
      ))}
    </span>
  );
}
