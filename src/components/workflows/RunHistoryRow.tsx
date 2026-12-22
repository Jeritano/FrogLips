import { useMemo } from "react";
import type { WorkflowRunRecord, WorkflowRunResultRecord } from "../../lib/tauri-api";
import { VisibleText } from "../VisibleText";

/** One run in the history list. Collapsed shows when/status/card summary +
 *  the last card's output preview; expanded shows every card's full output. */
export function RunHistoryRow({
  run,
  expanded,
  onToggle,
}: {
  run: WorkflowRunRecord;
  expanded: boolean;
  onToggle: () => void;
}) {
  // `results_json` is the persisted runner summary; tolerate null / bad JSON.
  const parsed = useMemo<WorkflowRunResultRecord | null>(() => {
    if (!run.results_json) return null;
    try {
      return JSON.parse(run.results_json) as WorkflowRunResultRecord;
    } catch {
      return null;
    }
  }, [run.results_json]);

  const cards = parsed?.cards ?? [];
  // Preview = the last card that produced output (the chain's tail result).
  const previewCard = [...cards].reverse().find((c) => c.output.trim() !== "");
  const failedCount = cards.filter((c) => c.status === "error").length;

  return (
    <li className="wf-run-history-item" data-state={run.status}>
      <button
        type="button"
        className="wf-run-history-head"
        onClick={onToggle}
        aria-expanded={expanded}
        data-testid={`run-history-row-${run.id}`}
      >
        <span aria-hidden="true" className="wf-run-history-disclose">
          {expanded ? "▾" : "▸"}
        </span>
        <span
          className={`wf-run-history-status wf-run-history-status-${run.status}`}
        >
          {run.status === "ok" ? "✓ ok" : "✗ failed"}
        </span>
        <span className="wf-run-history-when">
          {formatRunTimestamp(run.started_at)}
        </span>
        <span className="wf-run-history-meta">
          {cards.length} card{cards.length === 1 ? "" : "s"}
          {failedCount > 0 ? ` · ${failedCount} errored` : ""}
          {parsed?.halted ? " · halted" : ""}
        </span>
      </button>
      {!expanded && previewCard && (
        <pre className="wf-run-history-preview">
          <VisibleText text={truncatePreview(previewCard.output)} />
        </pre>
      )}
      {expanded && (
        <div className="wf-run-history-detail">
          {cards.length === 0 ? (
            <p className="wf-run-history-nodata">
              No per-card detail was recorded for this run.
            </p>
          ) : (
            cards.map((c, i) => (
              <div
                key={`${c.cardId}-${i}`}
                className="wf-run-history-card"
                data-state={c.status}
              >
                <div className="wf-run-history-card-head">
                  <span className="wf-run-history-card-name">
                    <VisibleText text={c.name} />
                  </span>
                  <span className="wf-run-history-card-status">{c.status}</span>
                </div>
                {c.error && (
                  <pre className="wf-run-output wf-run-error">
                    <VisibleText text={c.error} />
                  </pre>
                )}
                {c.output && (
                  <pre className="wf-run-history-card-output">
                    <VisibleText text={c.output} />
                  </pre>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </li>
  );
}

/** Format a unix-SECONDS run timestamp as a readable local date+time. */
function formatRunTimestamp(unixSecs: number): string {
  if (!Number.isFinite(unixSecs) || unixSecs <= 0) return "unknown time";
  try {
    return new Date(unixSecs * 1000).toLocaleString();
  } catch {
    return "unknown time";
  }
}

/** Single-line-ish preview of a card output for the collapsed history row. */
function truncatePreview(text: string): string {
  const flat = [...text.replace(/\s+/g, " ").trim()];
  return flat.length > 200 ? `${flat.slice(0, 200).join("")}…` : flat.join("");
}
