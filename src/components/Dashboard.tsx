import { useEffect, useRef, useState } from "react";
import { RotateCw, X } from "lucide-react";
import { useModalA11y } from "../lib/use-modal-a11y";
import { isBackdropClick } from "../lib/backdrop";
import type { AgentSessionMetricsRow, ToolLatencyRow } from "../types";
import { ClaudeSkillsPanel } from "./ClaudeSkillsPanel";
import { ApprovalsCard } from "./dashboard/ApprovalsCard";
import { IterationsCard } from "./dashboard/IterationsCard";
import { ModelPerfCard } from "./dashboard/ModelPerfCard";
import { StorageCard } from "./dashboard/StorageCard";
import { ThroughputCard } from "./dashboard/ThroughputCard";
import { ToolCountsCard } from "./dashboard/ToolCountsCard";
import { ToolLatencyCard } from "./dashboard/ToolLatencyCard";
import { useStorage } from "./dashboard/useStorage";
import { useUsageData, WINDOW_OPTIONS } from "./dashboard/useUsageData";

interface Props {
  open: boolean;
  onClose: () => void;
}

const NO_LATENCY: ToolLatencyRow[] = [];
const NO_SESSIONS: AgentSessionMetricsRow[] = [];

/** Usage dashboard: one card per question, over the chosen time window. */
export function Dashboard({ open, onClose }: Props) {
  const [err, setErr] = useState<string | null>(null);
  const storage = useStorage(setErr);
  const { windowKey, setWindowKey, summary, perfRows, busy, refresh } =
    useUsageData(open, storage.refresh, setErr);
  // The Skills panel is an app-wide setting that opens over the dashboard and
  // closes with it.
  const [claudeSkillsOpen, setClaudeSkillsOpen] = useState(false);
  useEffect(() => {
    if (!open) setClaudeSkillsOpen(false);
  }, [open]);

  if (!open) return null;

  const sessions = summary?.session_metrics ?? NO_SESSIONS;

  return (
    <DashboardOverlay open={open} onClose={onClose}>
      <div className="dashboard-modal">
        <header className="dashboard-header">
          <h2>Usage dashboard</h2>
          <div className="dashboard-controls">
            <div
              className="dashboard-windows"
              role="radiogroup"
              aria-label="Time window"
            >
              {WINDOW_OPTIONS.map((w) => (
                <label
                  key={w.key}
                  className={`dashboard-window ${windowKey === w.key ? "active" : ""}`}
                >
                  <input
                    type="radio"
                    name="dashboard-window"
                    value={w.key}
                    checked={windowKey === w.key}
                    onChange={() => setWindowKey(w.key)}
                  />
                  {w.label}
                </label>
              ))}
            </div>
            <button
              className="dashboard-refresh"
              onClick={() => void refresh()}
              disabled={busy}
              title="Refresh now"
            >
              {busy ? "…" : <RotateCw size={16} />}
            </button>
            <button
              className="dashboard-close"
              onClick={onClose}
              aria-label="Close dashboard"
            >
              <X size={16} />
            </button>
          </div>
        </header>

        {err && <div className="dashboard-error">{err}</div>}

        <div className="dashboard-grid">
          <ModelPerfCard rows={perfRows} />
          <ToolCountsCard counts={summary?.tool_counts ?? []} />
          <ToolLatencyCard rows={summary?.tool_latency ?? NO_LATENCY} />
          <IterationsCard sessions={sessions} />
          <ThroughputCard
            sessions={sessions}
            promptTokens={summary?.total_prompt_tokens ?? 0}
            completionTokens={summary?.total_completion_tokens ?? 0}
          />
          <ApprovalsCard approvals={summary?.approval_counts ?? []} />
          <section
            className="dashboard-card"
            data-testid="dashboard-claude-skills"
          >
            <h3>Skills</h3>
            <div className="dashboard-empty">
              Manage imported skills. Enabled skills are offered to agents in
              chat and to flow cards that list the skill tools (never to remote
              chat-platform runs), via <code>list_claude_skills()</code>.
            </div>
            <div className="dashboard-actions">
              <button
                type="button"
                className="dashboard-action-btn"
                data-testid="dashboard-open-claude-skills"
                onClick={() => setClaudeSkillsOpen(true)}
              >
                Manage Skills
              </button>
            </div>
          </section>
          <StorageCard storage={storage} />
        </div>
      </div>

      <ClaudeSkillsPanel
        open={claudeSkillsOpen}
        onClose={() => setClaudeSkillsOpen(false)}
      />
    </DashboardOverlay>
  );
}

/**
 * Wraps the dashboard in the modal overlay div + a11y hook. Split out so the
 * hook can own the container ref without polluting the main component body.
 */
function DashboardOverlay({
  open,
  onClose,
  children,
}: {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open, onClose, containerRef: ref });
  return (
    <div
      className="dashboard-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Usage dashboard"
      data-testid="dashboard"
      ref={ref}
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
    >
      {children}
    </div>
  );
}
