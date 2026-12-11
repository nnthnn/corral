import { type RefObject, useLayoutEffect, useRef } from "react";

/** Keeps a native `<dialog>` element's open/closed state in sync with a
 * boolean prop. Only drives the store-to-DOM direction — pair this with an
 * `onClose` handler on the `<dialog>` itself (native `close`, fired on
 * Escape too) that flips the same boolean back off, or the two can drift.
 *
 * `useLayoutEffect`, not `useEffect`: a caller can close the dialog and
 * reopen it for a different target in quick succession (confirm one
 * removal, focus moves on, confirm the next). Opening in a passive effect
 * would leave the new content clickable for a frame while the element was
 * still closed in the DOM, and a click landing in that window is silently
 * dropped — the button reads as dead until something later lands after the
 * effect. A layout effect opens the element before the browser paints it. */
export function useDialogRef(
  open: boolean,
): RefObject<HTMLDialogElement | null> {
  const ref = useRef<HTMLDialogElement | null>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);
  return ref;
}
