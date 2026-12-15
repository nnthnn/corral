/** Input types that are clickable controls rather than places to type text —
 * focus on one of these must not count as "the user is typing". */
const NON_TEXT_INPUT_TYPES = [
  "button",
  "submit",
  "reset",
  "checkbox",
  "radio",
  "range",
  "file",
  "color",
];

/** Whether `target` is a text-entry surface: a text-ish `<input>`, a
 * `<textarea>`, a `<select>`, or contenteditable content. Shared by the
 * focus-grab guard in `session.ts` and the global-shortcuts guard in
 * `useGlobalShortcuts.ts` so the two never drift. */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.includes(target.type);
  }
  return (
    target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement
  );
}
