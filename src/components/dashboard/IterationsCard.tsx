import { useMemo } from "react";
import type { AgentSessionMetricsRow } from "../../types";

/** Runs with this many iterations or more share the last histogram bar. */
const ITER_CAP = 40;

function histogramIterations(
  rows: AgentSessionMetricsRow[],
  maxBucket = ITER_CAP,
): number[] {
  const buckets = new Array(maxBucket + 1).fill(0);
  for (const r of rows) {
    const i = Math.max(0, Math.min(maxBucket, r.iterations));
    buckets[i]++;
  }
  // Trim trailing zeros for compactness, but keep at least 10 buckets.
  let last = buckets.length - 1;
  while (last > 9 && buckets[last] === 0) last--;
  return buckets.slice(0, last + 1);
}

/** How many steps agent runs took, as a histogram. */
export function IterationsCard({
  sessions,
}: {
  sessions: AgentSessionMetricsRow[];
}) {
  // Up to 10,000 rows: only counted again when they change.
  const buckets = useMemo(() => histogramIterations(sessions), [sessions]);
  const max = buckets.reduce((m, c) => Math.max(m, c), 0);
  return (
    <section className="dashboard-card" data-testid="dashboard-iterations">
      <h3>Iterations / session</h3>
      {sessions.length === 0 ? (
        <div className="dashboard-empty">No completed agent sessions yet.</div>
      ) : (
        <IterationHistogram buckets={buckets} max={max} />
      )}
      <div className="dashboard-hint">
        {sessions.length} session{sessions.length === 1 ? "" : "s"}
      </div>
    </section>
  );
}

function IterationHistogram({
  buckets,
  max,
}: {
  buckets: number[];
  max: number;
}) {
  const W = 360;
  const H = 120;
  const PAD_L = 22;
  const PAD_B = 18;
  const innerW = W - PAD_L - 4;
  const innerH = H - PAD_B - 4;
  const bw = buckets.length > 0 ? innerW / buckets.length : 0;
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="dashboard-svg"
      preserveAspectRatio="none"
    >
      {buckets.map((c, i) => {
        const h = max > 0 ? (c / max) * innerH : 0;
        return (
          <rect
            key={i}
            x={PAD_L + i * bw + 1}
            y={4 + (innerH - h)}
            width={Math.max(1, bw - 2)}
            height={h}
            fill="var(--accent)"
            opacity={c > 0 ? 0.85 : 0.15}
          >
            <title>{`${i}${i === ITER_CAP ? "+" : ""} iter: ${c}`}</title>
          </rect>
        );
      })}
      {/* x-axis tick labels: 0, mid, end */}
      <text x={PAD_L} y={H - 4} className="dashboard-svg-tick">
        0
      </text>
      <text
        x={PAD_L + innerW / 2}
        y={H - 4}
        className="dashboard-svg-tick"
        textAnchor="middle"
      >
        {Math.floor((buckets.length - 1) / 2)}
      </text>
      <text x={W - 4} y={H - 4} className="dashboard-svg-tick" textAnchor="end">
        {buckets.length - 1}
        {buckets.length - 1 === ITER_CAP ? "+" : ""}
      </text>
      {/* y-axis max */}
      <text x={4} y={12} className="dashboard-svg-tick">
        {max}
      </text>
    </svg>
  );
}
