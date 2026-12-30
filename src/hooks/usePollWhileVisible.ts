import { useEffect } from "react";

/**
 * Runs `poll` now, then every `ms` while the window is visible, and at once
 * when it becomes visible again. `poll` must keep one identity.
 */
export function usePollWhileVisible(poll: () => unknown, ms: number): void {
  useEffect(() => {
    void poll();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void poll();
    }, ms);
    const onVis = () => {
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [poll, ms]);
}
