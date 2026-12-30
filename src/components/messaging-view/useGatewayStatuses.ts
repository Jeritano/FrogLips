import { useEffect, useState } from "react";
import { api } from "../../lib/tauri-api";
import type { GatewayStatus } from "../../types";

/** How every running channel is doing, asked every three seconds while the
 *  window is seen. */
export function useGatewayStatuses(): GatewayStatus[] {
  const [statuses, setStatuses] = useState<GatewayStatus[]>([]);

  useEffect(() => {
    let alive = true;
    const tick = () => {
      if (document.hidden) return;
      void api.messagingStatus().then(
        (s) => {
          if (!alive) return;
          // Keep the old array when nothing changed, to skip the redraw.
          setStatuses((prev) =>
            JSON.stringify(prev) === JSON.stringify(s) ? prev : s,
          );
        },
        () => undefined,
      );
    };
    tick();
    const id = setInterval(tick, 3000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  return statuses;
}
