import { useCallback, useEffect, useRef, useState } from "react";
import { History, X } from "lucide-react";
import { api } from "../../../lib/tauri-api";
import type { WorkflowRunRecord } from "../../../lib/tauri-api";
import { isBackdropClick } from "../../../lib/backdrop";
import { logDiag } from "../../../lib/diagnostics";
import { useModalA11y } from "../../../lib/use-modal-a11y";
import { EmptyState } from "../../EmptyState";
import { RunHistoryRow } from "../RunHistoryRow";

interface RunHistoryPanelProps {
  workflowId: number;
  workflowName: string;
  open: boolean;
  onClose: () => void;
  /** Changes when a run of this workflow finishes — forces a refetch. */
  refetchKey: number;
}

/**
 * The past runs of a flow, newest first (the backend limits how many): when
 * each ran, its status and a preview of every card's output. A row expands to
 * show every card's full recorded output. Uses the look of the Skills panel.
 */
export function RunHistoryPanel({
  workflowId,
  workflowName,
  open,
  onClose,
  refetchKey,
}: RunHistoryPanelProps) {
  const [rows, setRows] = useState<WorkflowRunRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Ids of the runs the user has expanded to see full per-card output.
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  const refresh = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      setRows(await api.workflowRunsList(workflowId));
    } catch (e) {
      setErr(`Load failed: ${e}`);
      logDiag({
        level: "warn",
        source: "run-history-panel",
        message: "workflowRunsList failed",
        detail: e,
      });
    } finally {
      setLoading(false);
    }
  }, [workflowId]);

  // Fetch when the panel opens, when the workflow changes while open, and when
  // a run of this workflow completes (refetchKey bump). Clear expansion state
  // on a workflow switch so a stale run id can't stay expanded.
  useEffect(() => {
    if (!open) return;
    setExpanded(new Set());
    void refresh();
  }, [open, workflowId, refetchKey, refresh]);

  const overlayRef = useRef<HTMLDivElement>(null);
  useModalA11y({ open, onClose, containerRef: overlayRef });

  if (!open) return null;

  const toggle = (id: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div
      className="skills-panel-overlay"
      data-testid="run-history-panel"
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Run history for ${workflowName}`}
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
    >
      <div className="skills-panel-box">
        <header className="skills-panel-header">
          <h2 className="skills-panel-title">
            Run history ·{" "}
            <span className="skills-panel-wf">{workflowName}</span>
          </h2>
          <button
            type="button"
            className="skills-panel-close"
            onClick={onClose}
            aria-label="Close run history"
            data-testid="run-history-close"
          >
            <X size={16} />
          </button>
        </header>

        {err && (
          <div className="wf-error" role="alert" onClick={() => setErr(null)}>
            {err}
          </div>
        )}

        <div className="skills-panel-body">
          {rows.length === 0 && !loading ? (
            <EmptyState
              icon={<History size={24} />}
              heading="No runs yet"
              sub="Runs of this workflow — manual or scheduled — are recorded here so you can review when they ran and what each card produced."
              data-testid="run-history-empty"
            />
          ) : (
            <ul className="wf-run-history-list" data-testid="run-history-list">
              {loading && rows.length === 0 && (
                <li className="wf-run-history-loading">Loading…</li>
              )}
              {rows.map((r) => (
                <RunHistoryRow
                  key={r.id}
                  run={r}
                  expanded={expanded.has(r.id)}
                  onToggle={() => toggle(r.id)}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
