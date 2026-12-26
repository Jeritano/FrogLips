import { useCallback, useEffect, useState } from "react";
import { api, type HealthSubsystem } from "../lib/tauri-api";
import { useTauriEvent } from "./useTauriEvent";

const POLL_MS = 5_000;

/**
 * Subsystems (backend, MCP, workspace) that are degraded or failed now. A
 * problem always comes with an `app-diagnostics` event; a recovery may not, so
 * a timer asks as well while the window is visible.
 */
export function useDegradedHealth(): HealthSubsystem[] {
  const [degraded, setDegraded] = useState<HealthSubsystem[]>([]);
  const refresh = useCallback(() => {
    api.healthSnapshot().then(
      (rows) => {
        const next = rows.filter((r) => r.state !== "ok");
        // Keep the old array when nothing changed, to skip the redraw.
        setDegraded((prev) =>
          JSON.stringify(prev) === JSON.stringify(next) ? prev : next,
        );
      },
      () => {
        /* keep what is shown; the next round asks again */
      },
    );
  }, []);

  useTauriEvent("app-diagnostics", refresh);
  useEffect(() => {
    refresh();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [refresh]);
  return degraded;
}
