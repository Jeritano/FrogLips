import { useCallback, useState } from "react";
import type { RouteDecision } from "../../lib/chat-router";

/** Auto-route: each plain message goes to the configured model that fits it
 *  best. The switch is remembered between starts. */
export function useAutoRoute() {
  const [autoRoute, setAutoRoute] = useState<boolean>(
    () => localStorage.getItem("chat.autoRoute") === "1",
  );
  /** Where the last message went. */
  const [routed, setRouted] = useState<RouteDecision | null>(null);
  const toggleAutoRoute = useCallback(() => {
    setAutoRoute((on) => {
      const next = !on;
      localStorage.setItem("chat.autoRoute", next ? "1" : "0");
      if (!next) setRouted(null);
      return next;
    });
  }, []);
  return { autoRoute, toggleAutoRoute, routed, setRouted };
}
