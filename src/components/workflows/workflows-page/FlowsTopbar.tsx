import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Draws the page's controls in the app's own top bar, in the same row as the
 * chat ModelPicker, so the bar keeps its height across views. App mounts the
 * slot; until it has, there is no top bar, and the next draw finds it.
 */
export function FlowsTopbar({ children }: { children: ReactNode }) {
  const slot =
    typeof document !== "undefined"
      ? document.getElementById("workflow-topbar-slot")
      : null;
  return slot && createPortal(children, slot);
}
