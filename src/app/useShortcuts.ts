import { useEffect } from "react";
import { useEvent } from "../hooks/useEvent";

/** The keys that work anywhere in the window, except in a text field. */
export function useShortcuts(run: {
  newChat: () => void;
  openModelLibrary: () => void;
  togglePalette: () => void;
  toggleCheatsheet: () => void;
  openSettings: () => void;
}): void {
  const onKeyDown = useEvent((e: KeyboardEvent) => {
    // A typed "?" must stay a "?", and Cmd+N in the rename field would throw
    // the edit away. `isContentEditable` is also true for what is inside an
    // editable element.
    const t = e.target as Element | null;
    const inField =
      t instanceof HTMLInputElement ||
      t instanceof HTMLTextAreaElement ||
      (t instanceof HTMLElement && t.isContentEditable);
    if (inField) return;
    // Shift is part of "?" on most keyboards, so it is not checked.
    if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      run.toggleCheatsheet();
      return;
    }
    if (!(e.metaKey || e.ctrlKey)) return;
    switch (e.key.toLowerCase()) {
      case "n":
        e.preventDefault();
        run.newChat();
        return;
      case "l":
        e.preventDefault();
        run.openModelLibrary();
        return;
      case "k":
        e.preventDefault();
        run.togglePalette();
        return;
      case ",":
        e.preventDefault();
        run.openSettings();
        return;
    }
  });
  useEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onKeyDown]);
}
