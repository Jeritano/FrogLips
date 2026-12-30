import { useEffect, type RefObject } from "react";

/** Closes an open menu on Escape and, when `within` is given, on a press
 *  anywhere outside it. */
export function useDismiss(
  open: boolean,
  onClose: () => void,
  within?: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (within && !within.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose, within]);
}
