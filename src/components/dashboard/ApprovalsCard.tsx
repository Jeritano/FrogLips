import type { ApprovalCount } from "../../types";
import { fmtInt } from "./format";

/* Color for each approval slice — matches the audit-log palette. Hex, not CSS
 * variables, so the SVG <path fill={…}> attribute resolves at render time. */
const APPROVAL_COLORS: Record<string, string> = {
  auto: "#71717a",
  session_allowed: "#22c55e",
  full_access: "#f59e0b",
  user_allowed: "#6366f1",
  denied: "#ef4444",
  dry_run: "#6cb6ff",
};

/** Who allowed the tool calls, as a pie. */
export function ApprovalsCard({ approvals }: { approvals: ApprovalCount[] }) {
  const total = approvals.reduce((s, a) => s + a.count, 0);
  return (
    <section className="dashboard-card" data-testid="dashboard-approvals">
      <h3>Approval mix</h3>
      {approvals.length === 0 ? (
        <div className="dashboard-empty">No tool calls in window.</div>
      ) : (
        <ApprovalPie approvals={approvals} total={total} />
      )}
    </section>
  );
}

function ApprovalPie({
  approvals,
  total,
}: {
  approvals: ApprovalCount[];
  total: number;
}) {
  const R = 50;
  const CX = 60;
  const CY = 60;
  let acc = 0;
  const slices = approvals.map((a) => {
    const start = (acc / total) * Math.PI * 2;
    acc += a.count;
    const end = (acc / total) * Math.PI * 2;
    const large = end - start > Math.PI ? 1 : 0;
    const x1 = CX + R * Math.cos(start - Math.PI / 2);
    const y1 = CY + R * Math.sin(start - Math.PI / 2);
    const x2 = CX + R * Math.cos(end - Math.PI / 2);
    const y2 = CY + R * Math.sin(end - Math.PI / 2);
    // Full-circle special case: rendering as a path with d=… fails to draw
    // when the slice covers the entire ring. Fall back to a plain circle.
    const isFull = a.count === total;
    return {
      approval: a.approval,
      count: a.count,
      color: APPROVAL_COLORS[a.approval] ?? "#a1a1aa",
      d: isFull
        ? null
        : `M ${CX} ${CY} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${R} ${R} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`,
      isFull,
    };
  });
  return (
    <div className="dashboard-pie-wrap">
      <svg viewBox="0 0 120 120" className="dashboard-svg dashboard-pie">
        {slices.map((s, i) =>
          s.isFull ? (
            <circle key={i} cx={CX} cy={CY} r={R} fill={s.color}>
              <title>{`${s.approval}: ${s.count}`}</title>
            </circle>
          ) : (
            <path key={i} d={s.d ?? undefined} fill={s.color}>
              <title>{`${s.approval}: ${s.count}`}</title>
            </path>
          ),
        )}
      </svg>
      <ul className="dashboard-pie-legend">
        {slices.map((s) => (
          <li key={s.approval}>
            <span
              className="dashboard-pie-swatch"
              style={{ background: s.color }}
            />
            <span className="dashboard-pie-label">{s.approval}</span>
            <span className="dashboard-pie-count">
              {fmtInt(s.count)} (
              {total > 0 ? ((s.count / total) * 100).toFixed(0) : 0}%)
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
