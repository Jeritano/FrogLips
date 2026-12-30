import { Activity, lazy, Suspense, useRef } from "react";
import { ErrorBoundary } from "../components/ErrorBoundary";
import type { ServerStatus } from "../types";
import type { ViewId } from "./view-id";

// Each page is its own chunk, fetched when the user first opens it.
// Flows brings the React Flow canvas and its CSS.
const WorkflowsPage = lazy(() =>
  import("../components/workflows/WorkflowsPage").then((m) => ({
    default: m.WorkflowsPage,
  })),
);
const KnowledgeView = lazy(() =>
  import("../components/KnowledgeView").then((m) => ({
    default: m.KnowledgeView,
  })),
);
// Imports McpView itself, so the registry browser comes with this chunk.
const SkillsToolsView = lazy(() =>
  import("../components/SkillsToolsView").then((m) => ({
    default: m.SkillsToolsView,
  })),
);
const RoundtableView = lazy(() =>
  import("../components/RoundtableView").then((m) => ({
    default: m.RoundtableView,
  })),
);
const MessagingView = lazy(() =>
  import("../components/MessagingView").then((m) => ({
    default: m.MessagingView,
  })),
);

/** Every page besides the chat, which App renders itself. */
const KEPT_PAGES: {
  id: Exclude<ViewId, "chat">;
  label: string;
  render: (status: ServerStatus | null) => React.ReactNode;
}[] = [
  {
    id: "workflows",
    label: "Workflows",
    render: (status) => <WorkflowsPage status={status} />,
  },
  { id: "knowledge", label: "Knowledge", render: () => <KnowledgeView /> },
  { id: "mcp", label: "Skills & Tools", render: () => <SkillsToolsView /> },
  { id: "roundtable", label: "Roundtable", render: () => <RoundtableView /> },
  { id: "messaging", label: "Messaging", render: () => <MessagingView /> },
];

/**
 * The pages opened so far. A page stays mounted once opened, so what it was
 * doing (an indexing job, a card test, a half-filled form) is still there on
 * return. While hidden, Activity switches its effects off: no polling and no
 * keyboard shortcuts from a page nobody can see. Flow, Table and Messaging runs
 * live in App-level providers and never depended on their page.
 *
 * Each page has its own ErrorBoundary: a crash in one leaves the sidebar, which
 * the user needs to switch away from it.
 */
export function KeptPages({
  view,
  status,
}: {
  view: ViewId;
  status: ServerStatus | null;
}) {
  const openedViews = useRef(new Set<ViewId>()).current;
  openedViews.add(view);
  return KEPT_PAGES.map(
    (p) =>
      openedViews.has(p.id) && (
        <Activity key={p.id} mode={view === p.id ? "visible" : "hidden"}>
          <ErrorBoundary label={p.label}>
            <Suspense fallback={null}>{p.render(status)}</Suspense>
          </ErrorBoundary>
        </Activity>
      ),
  );
}
