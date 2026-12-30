import { useMemo, useState } from "react";
import type { ToolLatencyRow } from "../../types";
import { fmtInt, fmtMs } from "./format";

/** The columns the table can be sorted by. */
type LatencyKey =
  | "tool_name"
  | "count"
  | "avg_ms"
  | "p50_ms"
  | "p95_ms"
  | "max_ms";

/** How long each tool takes, sorted by the clicked column. */
export function ToolLatencyCard({ rows }: { rows: ToolLatencyRow[] }) {
  const [sortKey, setSortKey] = useState<LatencyKey>("count");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  const sorted = useMemo<ToolLatencyRow[]>(() => {
    return [...rows].sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (typeof av === "string" && typeof bv === "string") {
        return sortDir === "asc" ? av.localeCompare(bv) : bv.localeCompare(av);
      }
      const an = Number(av);
      const bn = Number(bv);
      return sortDir === "asc" ? an - bn : bn - an;
    });
  }, [rows, sortKey, sortDir]);

  function toggleSort(k: LatencyKey) {
    if (sortKey === k) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(k);
      setSortDir(k === "tool_name" ? "asc" : "desc");
    }
  }

  return (
    <section className="dashboard-card" data-testid="dashboard-latency">
      <h3>Tool latency</h3>
      {sorted.length === 0 ? (
        <div className="dashboard-empty">No tool calls in window.</div>
      ) : (
        <div className="dashboard-table-wrap">
          <table className="dashboard-table">
            <thead>
              <tr>
                {(
                  [
                    ["tool_name", "Tool"],
                    ["count", "n"],
                    ["avg_ms", "avg"],
                    ["p50_ms", "p50"],
                    ["p95_ms", "p95"],
                    ["max_ms", "max"],
                  ] as [LatencyKey, string][]
                ).map(([k, lbl]) => (
                  <th
                    key={k}
                    className={sortKey === k ? `sorted-${sortDir}` : ""}
                    role="button"
                    tabIndex={0}
                    aria-sort={
                      sortKey === k
                        ? sortDir === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                    onClick={() => toggleSort(k)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        toggleSort(k);
                      }
                    }}
                  >
                    {lbl}
                    {sortKey === k && (sortDir === "asc" ? " ▲" : " ▼")}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sorted.map((r) => (
                <tr key={r.tool_name}>
                  <td>{r.tool_name}</td>
                  <td className="num">{fmtInt(r.count)}</td>
                  <td className="num">{fmtMs(r.avg_ms)}</td>
                  <td className="num">{fmtMs(r.p50_ms)}</td>
                  <td className="num">{fmtMs(r.p95_ms)}</td>
                  <td className="num">{fmtMs(r.max_ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
