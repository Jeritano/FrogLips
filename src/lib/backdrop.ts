import type { MouseEvent } from "react";

/** Where the mouse button went down last. */
let pressedOn: EventTarget | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("mousedown", (e) => (pressedOn = e.target), true);
}

/**
 * True for a click on a dialog's dimmed background itself. Selecting text in
 * the dialog and letting go outside it also ends in a click on the background,
 * but must not close the dialog.
 */
export function isBackdropClick(e: MouseEvent): boolean {
  return (
    e.target === e.currentTarget &&
    (pressedOn === null || pressedOn === e.currentTarget)
  );
}
