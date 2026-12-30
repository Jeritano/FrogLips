import {
  Blocks,
  BookOpen,
  MessageSquare,
  Send,
  Users,
  Zap,
} from "lucide-react";
import { useRoundtableRun } from "../lib/roundtable/run-context";
import { useWorkflowRunControl } from "../lib/workflow/run-context";
import type { ViewId } from "./view-id";

/** Top-level views, in sidebar nav order. */
const NAV_ITEMS: { id: ViewId; label: string; icon: React.ReactNode }[] = [
  // Flows leads the nav — orchestrating small local models is the headline.
  { id: "workflows", label: "Flows", icon: <Zap size={17} /> },
  { id: "chat", label: "Chat", icon: <MessageSquare size={17} /> },
  { id: "roundtable", label: "Table", icon: <Users size={17} /> },
  { id: "knowledge", label: "Knowledge", icon: <BookOpen size={17} /> },
  // The id stays "mcp": the froglips:navigate event uses it.
  { id: "mcp", label: "Skills & Tools", icon: <Blocks size={17} /> },
  // Run the agent over chat platforms (Telegram).
  { id: "messaging", label: "Messaging", icon: <Send size={17} /> },
];

/**
 * The stacked page buttons at the top of the sidebar, one per view, with a dot
 * on each page where something is running.
 *
 * It draws again on every streamed word of a table discussion, so it must stay
 * a leaf: nothing else may be drawn from here. Flow runs only reach it when
 * they start and stop.
 */
export function ViewNav({
  view,
  setView,
  chatRunning,
}: {
  view: ViewId;
  setView: (v: ViewId) => void;
  chatRunning: boolean;
}) {
  const { runningWorkflowId } = useWorkflowRunControl();
  const workflowsRunning = runningWorkflowId !== null;
  const { running: roundtableRunning } = useRoundtableRun();

  return (
    <div className="view-nav" role="tablist" aria-label="App views">
      {NAV_ITEMS.map((it) => {
        const active = view === it.id;
        const busy =
          (it.id === "workflows" && workflowsRunning) ||
          (it.id === "chat" && chatRunning && !active) ||
          (it.id === "roundtable" && roundtableRunning);
        return (
          <button
            key={it.id}
            type="button"
            role="tab"
            aria-selected={active}
            className={`view-nav-btn${active ? " active" : ""}`}
            onClick={() => setView(it.id)}
            data-testid={`view-tab-${it.id}`}
          >
            <span className="view-nav-icon" aria-hidden="true">
              {it.icon}
            </span>
            <span className="view-nav-label">{it.label}</span>
            {busy && <span className="view-nav-dot" />}
          </button>
        );
      })}
    </div>
  );
}
