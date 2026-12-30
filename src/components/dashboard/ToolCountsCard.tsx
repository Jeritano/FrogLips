import type { DashboardSummary } from "../../types";
import { fmtInt } from "./format";

/** How often each tool was called. */
export function ToolCountsCard({
  counts,
}: {
  counts: DashboardSummary["tool_counts"];
}) {
  const max = counts.reduce((m, t) => Math.max(m, t.count), 0);
  return (
    <section className="dashboard-card" data-testid="dashboard-tool-counts">
      <h3>Top tools ({counts.length})</h3>
      {counts.length === 0 ? (
        <div className="dashboard-empty">No tool calls in window.</div>
      ) : (
        <div className="dashboard-bars">
          {counts.map((t) => {
            const w = max > 0 ? (t.count / max) * 100 : 0;
            return (
              <div key={t.tool_name} className="dashboard-bar-row">
                <div className="dashboard-bar-label" title={t.tool_name}>
                  {t.tool_name}
                </div>
                <div className="dashboard-bar-track">
                  <div
                    className="dashboard-bar-fill"
                    style={{ width: `${w}%` }}
                  />
                </div>
                <div className="dashboard-bar-count">{fmtInt(t.count)}</div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
