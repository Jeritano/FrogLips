import type { ModelPerfRow } from "./useUsageData";

/** How fast each model answers: tokens per second while writing, and the wait
 *  for the first token (TTFT). */
export function ModelPerfCard({ rows }: { rows: ModelPerfRow[] }) {
  return (
    <section className="dashboard-card" data-testid="dashboard-model-perf">
      <h3>Model performance</h3>
      {rows.length === 0 ? (
        <div className="dashboard-empty">
          No samples yet — send a few messages on a local Ollama model.
        </div>
      ) : (
        <table className="dashboard-table">
          <thead>
            <tr>
              <th>Model</th>
              <th>tok/s</th>
              <th>TTFT</th>
              <th>n</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 8).map((r) => (
              <tr key={`${r.backend}:${r.model}`}>
                <td title={`${r.model} (${r.backend})`}>{r.model}</td>
                <td>{r.avg_tok_per_sec.toFixed(1)}</td>
                <td>
                  {r.avg_ttft_ms >= 1000
                    ? `${(r.avg_ttft_ms / 1000).toFixed(1)}s`
                    : `${Math.round(r.avg_ttft_ms)}ms`}
                </td>
                <td>{r.samples}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
