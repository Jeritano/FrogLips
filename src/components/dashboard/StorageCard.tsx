import { fmtBytesBinary as fmtBytes } from "../../lib/format";
import { fmtInt } from "./format";
import type { StorageMaintenance } from "./useStorage";

/** The size of the database, a safe "Optimize now", and a "Reclaim disk" that
 *  asks first. The app also does the safe part by itself on a schedule. */
export function StorageCard({ storage }: { storage: StorageMaintenance }) {
  const { stats, lastReport, busy, confirmVacuum, setConfirmVacuum, run } =
    storage;
  return (
    <section className="dashboard-card" data-testid="dashboard-storage">
      <h3>Storage</h3>
      {stats == null ? (
        <div className="dashboard-empty">Loading storage stats…</div>
      ) : (
        <table className="dashboard-table">
          <tbody>
            <tr>
              <td>Database</td>
              <td className="num">{fmtBytes(stats.db_bytes, 1)}</td>
            </tr>
            <tr>
              <td>WAL</td>
              <td className="num">{fmtBytes(stats.wal_bytes, 1)}</td>
            </tr>
            <tr>
              <td>Archive</td>
              <td className="num">{fmtBytes(stats.archive_bytes, 1)}</td>
            </tr>
            <tr>
              <td>Conversations</td>
              <td className="num">{fmtInt(stats.conversations)}</td>
            </tr>
            <tr>
              <td>Messages</td>
              <td className="num">{fmtInt(stats.messages)}</td>
            </tr>
            <tr>
              <td>Archived messages</td>
              <td className="num">{fmtInt(stats.messages_archived)}</td>
            </tr>
            <tr>
              <td>Audit / perf / session rows</td>
              <td className="num">
                {fmtInt(stats.agent_audit_rows)} /{" "}
                {fmtInt(stats.model_perf_rows)} /{" "}
                {fmtInt(stats.agent_session_metrics_rows)}
              </td>
            </tr>
          </tbody>
        </table>
      )}
      {lastReport && (
        <div className="dashboard-hint" data-testid="storage-last-report">
          Last pass: archived {fmtInt(lastReport.archive.rows)} · trimmed{" "}
          {fmtInt(lastReport.caps.rows)} · {fmtBytes(lastReport.bytes_before, 1)}{" "}
          → {fmtBytes(lastReport.bytes_after, 1)}
          {lastReport.vacuumed ? " (VACUUMed)" : ""}
        </div>
      )}
      <div className="dashboard-actions">
        <button
          type="button"
          className="dashboard-action-btn"
          data-testid="storage-optimize"
          disabled={busy}
          onClick={() => void run(false)}
        >
          {busy ? "Working…" : "Optimize now"}
        </button>
        {confirmVacuum ? (
          <>
            <button
              type="button"
              className="dashboard-action-btn"
              data-testid="storage-vacuum-confirm"
              disabled={busy}
              onClick={() => void run(true)}
            >
              Confirm VACUUM
            </button>
            <button
              type="button"
              className="dashboard-action-btn"
              disabled={busy}
              onClick={() => setConfirmVacuum(false)}
            >
              Cancel
            </button>
          </>
        ) : (
          <button
            type="button"
            className="dashboard-action-btn"
            data-testid="storage-vacuum"
            disabled={busy}
            onClick={() => setConfirmVacuum(true)}
            title="Rewrites the whole database to reclaim disk. Briefly locks the DB."
          >
            Reclaim disk (VACUUM)
          </button>
        )}
      </div>
    </section>
  );
}
