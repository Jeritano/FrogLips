import { useCallback, useState } from "react";
import { BookOpen, Columns, Shuffle } from "lucide-react";
import type { RouteDecision } from "../../lib/chat-router";
import {
  getRagContextEnabled,
  setRagContextEnabled,
} from "../../lib/memory-client";
import { isCloudModel, modelPlaceTag } from "../../lib/model-locality";
import type { ServerStatus } from "../../types";
import { RoutesSettings } from "../RoutesSettings";

/** Which route the last message took, and where its model runs. */
function RouteChip({ routed }: { routed: RouteDecision }) {
  return (
    <span className="route-chip" title={routed.reason ?? routed.method}>
      → {routed.label} · <code>{routed.model}</code>
      {isCloudModel(routed.backend, routed.model) && (
        <span className="route-method">
          {" "}
          · ☁ {modelPlaceTag(routed.backend, routed.model)}
        </span>
      )}
      <span className="route-method"> · {routed.method}</span>
    </span>
  );
}

/**
 * The switches above the message box: Auto-route with its routes, use of the
 * indexed documents, and Compare. The first two are for plain chat only.
 */
export function RoutingBar({
  status,
  active,
  agentMode,
  autoRoute,
  onToggleAutoRoute,
  routed,
  compareMode,
  onToggleCompare,
}: {
  status: ServerStatus | null;
  /** False while another page is shown; the routes stay open behind it. */
  active: boolean;
  agentMode: boolean;
  autoRoute: boolean;
  onToggleAutoRoute: () => void;
  routed: RouteDecision | null;
  compareMode: boolean;
  onToggleCompare: () => void;
}) {
  const [showRoutes, setShowRoutes] = useState(false);
  const [ragContext, setRagContext] = useState<boolean>(() =>
    getRagContextEnabled(),
  );
  const toggleRagContext = useCallback(() => {
    setRagContext((on) => {
      const next = !on;
      setRagContextEnabled(next);
      return next;
    });
  }, []);

  return (
    <>
      <div className="chat-routing-bar">
        <button
          type="button"
          className={`route-toggle${autoRoute ? " on" : ""}`}
          onClick={onToggleAutoRoute}
          disabled={agentMode}
          title={
            agentMode
              ? "Auto-route applies to plain chat (turn off Agent mode)"
              : "Auto-route each message to the best-fit configured model"
          }
        >
          <Shuffle size={14} /> Auto-route {autoRoute ? "on" : "off"}
        </button>
        {autoRoute && (
          <button
            type="button"
            className="route-manage"
            onClick={() => setShowRoutes(true)}
          >
            Manage routes
          </button>
        )}
        {autoRoute && routed && <RouteChip routed={routed} />}
        <button
          type="button"
          className={`route-toggle${ragContext ? " on" : ""}`}
          onClick={toggleRagContext}
          disabled={agentMode}
          data-testid="rag-context-toggle"
          title={
            agentMode
              ? "Doc retrieval applies to plain chat (agent mode uses the search tool instead)"
              : "Auto-retrieve relevant chunks from your indexed documents and add them as context. Cloud models get them only if “Send my indexed document excerpts to cloud models” is on in Privacy & safety."
          }
        >
          <BookOpen size={14} /> Use docs {ragContext ? "on" : "off"}
        </button>
        <button
          type="button"
          className={`route-toggle${compareMode ? " on" : ""}`}
          onClick={onToggleCompare}
          data-testid="compare-toggle"
          title="Run one prompt across 2–3 models side by side (exploratory — not saved to chat)"
        >
          <Columns size={14} /> Compare {compareMode ? "on" : "off"}
        </button>
      </div>

      {active && showRoutes && (
        <RoutesSettings status={status} onClose={() => setShowRoutes(false)} />
      )}
    </>
  );
}
