import type { DiagEntry, DiagLevel } from "../../lib/diagnostics";

const LEVEL_COLORS: Record<DiagLevel, string> = {
  info: "var(--text-muted, #888)",
  warn: "var(--warn-fg)",
  error: "var(--accent, #c66)",
};

function detailToString(d: unknown): string {
  if (d === undefined) return "";
  if (typeof d === "string") return d;
  try {
    return JSON.stringify(d, null, 2);
  } catch {
    try {
      return String(d);
    } catch {
      return "[unserialisable]";
    }
  }
}

interface Props {
  rows: DiagEntry[];
  /** There are no entries at all, so it is not the filters that hide them. */
  nothingRecorded: boolean;
}

/** The recorded entries that pass the filters. */
export function EntryTable({ rows, nothingRecorded }: Props) {
  return (
    <div className="dashboard-card diag-list" data-testid="diag-list">
      {rows.length === 0 ? (
        <div className="dashboard-empty">
          {nothingRecorded
            ? "No diagnostics recorded yet — the app is quiet."
            : "No entries match the current filters."}
        </div>
      ) : (
        <table className="diag-table">
          <thead>
            <tr>
              <th>Time</th>
              <th>Level</th>
              <th>Source</th>
              <th>Message</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e, i) => {
              const detail = detailToString(e.detail);
              return (
                <tr
                  key={`${e.ts}-${i}`}
                  data-testid="diag-row"
                  data-level={e.level}
                  data-source={e.source}
                >
                  <td className="diag-cell-nowrap">{new Date(e.ts).toLocaleString()}</td>
                  <td style={{ color: LEVEL_COLORS[e.level] }}>
                    {e.level}
                  </td>
                  <td className="diag-cell-nowrap">{e.source}</td>
                  <td>
                    <div>{e.message}</div>
                    {detail && <pre className="diag-detail">{detail}</pre>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
