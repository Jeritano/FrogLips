import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/tauri-api";

/**
 * The parts of the app that are not well (a high agent tool-failure rate, for
 * example), so they show here and not only on the header pill. Nothing is
 * shown while all is well.
 */
export function HealthSection() {
  const [health, setHealth] = useState<
    { name: string; state: string; reason: string; since: number }[]
  >([]);

  // The agent tool-failure rate is worked out as a side effect of reading the
  // audit stats, so ask for those before reading the registry.
  const refreshHealth = useCallback(async () => {
    try {
      await api.agentAuditStats();
    } catch {
      /* observational — a stats failure must not hide the registry below */
    }
    try {
      const rows = await api.healthSnapshot();
      setHealth(rows.filter((r) => r.state !== "ok"));
    } catch {
      setHealth([]);
    }
  }, []);

  useEffect(() => {
    void refreshHealth();
  }, [refreshHealth]);

  if (health.length === 0) return null;

  return (
    <section
      className="dashboard-card diag-health"
      data-testid="diag-health"
    >
      <div className="diag-health-head">
        <h3>System health</h3>
        <button
          type="button"
          data-testid="diag-health-refresh"
          onClick={() => void refreshHealth()}
          title="Re-read the subsystem health registry"
        >
          Refresh
        </button>
      </div>
      <ul className="diag-health-list">
        {health.map((h) => (
          <li
            key={h.name}
            data-testid="diag-health-row"
            data-state={h.state}
            className={
              h.state === "failed"
                ? "diag-health-failed"
                : "diag-health-degraded"
            }
          >
            <span className="diag-health-name">{h.name}</span>
            <span className="diag-health-state">{h.state}</span>
            <span className="diag-health-reason">{h.reason}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
