import { useCallback, useState } from "react";
import { usePersistedState } from "../hooks/usePersistedState";

const MIN = 160;
const MAX = 420;

/** Whether the sidebar is collapsed, and its width, which is kept. */
export function useSidebarLayout() {
  const [collapsed, setCollapsed] = useState(false);
  const [width, setWidth] = usePersistedState<number>(
    "ui.leftSidebarWidth",
    208,
    (v): v is number => typeof v === "number" && v >= MIN && v <= MAX,
  );
  const toggleCollapsed = useCallback(() => setCollapsed((v) => !v), []);
  /** Mouse down on the handle: the width follows the pointer until it is let go. */
  const startResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = width;
      const onMove = (ev: MouseEvent) => {
        setWidth(Math.min(MAX, Math.max(MIN, startW + (ev.clientX - startX))));
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    [width, setWidth],
  );
  return { collapsed, toggleCollapsed, width, startResize };
}
