import { useMemo } from "react";
import type { AgentSessionMetricsRow } from "../../types";
import { fmtInt } from "./format";

function bucketSessions(
  rows: AgentSessionMetricsRow[],
  bucketCount = 30,
): { label: string; tokps: number }[] {
  if (rows.length === 0) return [];
  const sorted = [...rows].sort((a, b) => a.ts - b.ts);
  const first = sorted[0].ts;
  const last = sorted[sorted.length - 1].ts;
  const span = Math.max(1, last - first);
  const bw = span / bucketCount;
  const buckets: { sumTok: number; sumMs: number; ts: number }[] = Array.from(
    { length: bucketCount },
    (_, i) => ({ sumTok: 0, sumMs: 0, ts: first + i * bw }),
  );
  for (const r of sorted) {
    let idx = Math.floor((r.ts - first) / bw);
    if (idx >= bucketCount) idx = bucketCount - 1;
    if (idx < 0) idx = 0;
    buckets[idx].sumTok += r.completion_tokens;
    buckets[idx].sumMs += r.total_llm_ms;
  }
  // A stretch with no model time has no speed to plot.
  return buckets
    .filter((b) => b.sumMs > 0)
    .map((b) => ({
      label: new Date(b.ts).toLocaleString(),
      tokps: b.sumTok / (b.sumMs / 1000),
    }));
}

interface Props {
  sessions: AgentSessionMetricsRow[];
  promptTokens: number;
  completionTokens: number;
}

/** Tokens per second over the window, and the tokens used in it. */
export function ThroughputCard({
  sessions,
  promptTokens,
  completionTokens,
}: Props) {
  // Up to 10,000 rows: only sorted and grouped again when they change.
  const points = useMemo(() => bucketSessions(sessions, 30), [sessions]);
  const max = points.reduce((m, t) => Math.max(m, t.tokps), 0);
  return (
    <section className="dashboard-card" data-testid="dashboard-throughput">
      <h3>Token throughput (tok/s)</h3>
      {points.length === 0 || max === 0 ? (
        <div className="dashboard-empty">No throughput data yet.</div>
      ) : (
        <ThroughputLine points={points} max={max} />
      )}
      <div className="dashboard-hint">
        prompt {fmtInt(promptTokens)} · completion {fmtInt(completionTokens)}
      </div>
    </section>
  );
}

function ThroughputLine({
  points,
  max,
}: {
  points: { label: string; tokps: number }[];
  max: number;
}) {
  const W = 360;
  const H = 120;
  const PAD_L = 26;
  const PAD_B = 18;
  const innerW = W - PAD_L - 4;
  const innerH = H - PAD_B - 4;
  const n = points.length;
  if (n === 0 || max === 0) return null;
  const path = points
    .map((p, i) => {
      const x = PAD_L + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW);
      const y = 4 + (innerH - (p.tokps / max) * innerH);
      return `${i === 0 ? "M" : "L"} ${x.toFixed(2)} ${y.toFixed(2)}`;
    })
    .join(" ");
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="dashboard-svg"
      preserveAspectRatio="none"
    >
      <path d={path} fill="none" stroke="var(--accent)" strokeWidth={1.5} />
      {points.map((p, i) => {
        const x = PAD_L + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW);
        const y = 4 + (innerH - (p.tokps / max) * innerH);
        return (
          <circle key={i} cx={x} cy={y} r={1.5} fill="var(--accent)">
            <title>{`${p.label}: ${p.tokps.toFixed(1)} tok/s`}</title>
          </circle>
        );
      })}
      <text x={4} y={12} className="dashboard-svg-tick">
        {max.toFixed(0)}
      </text>
      <text x={4} y={H - PAD_B + 12} className="dashboard-svg-tick">
        0
      </text>
    </svg>
  );
}
