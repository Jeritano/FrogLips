import { useCallback, useEffect, useRef, useState } from "react";
import { listDiag, subscribeDiag, type DiagEntry } from "../lib/diagnostics";
import { useModalA11y } from "../lib/use-modal-a11y";
import { isBackdropClick } from "../lib/backdrop";
import { copyEntries } from "./diagnostics-panel/copy-entries";
import { CrashLogSection } from "./diagnostics-panel/CrashLogSection";
import { DataSection, type DataStatus } from "./diagnostics-panel/DataSection";
import { EntryControls } from "./diagnostics-panel/EntryControls";
import { EntryTable } from "./diagnostics-panel/EntryTable";
import { HealthSection } from "./diagnostics-panel/HealthSection";
import { useEntryFilter } from "./diagnostics-panel/useEntryFilter";

interface Props {
  open: boolean;
  onClose: () => void;
}

/**
 * Diagnostics page: the messages kept in memory by `src/lib/diagnostics.ts`,
 * what is not well right now, the crash log, and the data files (backup,
 * export, import, bug-report bundle). It takes no action on what failed.
 */
export function DiagnosticsPanel({ open, onClose }: Props) {
  const [entries, setEntries] = useState<DiagEntry[]>(() => listDiag());
  const filter = useEntryFilter(entries);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  // Shown in the Data section; the crash log's folder button reports here too.
  const [dataStatus, setDataStatus] = useState<DataStatus | null>(null);
  // App version (shown in the header + useful when a user files a bug).
  const [appVersion, setAppVersion] = useState<string>("");
  useEffect(() => {
    let alive = true;
    void import("@tauri-apps/api/app")
      .then((m) => m.getVersion())
      .then((v) => {
        if (alive) setAppVersion(v);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Subscribe to live updates while the panel is open. We always render off
  // the latest snapshot so a warning that fires while the modal is showing
  // appears without a manual refresh.
  useEffect(() => {
    if (!open) return;
    const off = subscribeDiag((snap) => setEntries(snap));
    return () => {
      off();
    };
  }, [open]);

  // The next opening starts without the last one's result line.
  useEffect(() => {
    if (!open) setDataStatus(null);
  }, [open]);

  const handleCopy = useCallback(async () => {
    setCopyStatus(await copyEntries(entries));
    setTimeout(() => setCopyStatus(null), 2500);
  }, [entries]);

  if (!open) return null;

  return (
    <DiagnosticsOverlay open={open} onClose={onClose}>
      <div className="dashboard-modal diag-modal">
        <header className="dashboard-header">
          <h2>
            Diagnostics
            {appVersion && (
              <span className="diag-version"> · Froglips v{appVersion}</span>
            )}
          </h2>
          <EntryControls
            filter={filter}
            onCopy={() => void handleCopy()}
            onClose={onClose}
          />
        </header>

        {copyStatus && (
          <div
            className="dashboard-error diag-copy-status"
            data-testid="diag-copy-status"
            role="status"
          >
            {copyStatus}
          </div>
        )}

        <EntryTable
          rows={filter.filtered}
          nothingRecorded={entries.length === 0}
        />
        <HealthSection />
        <DataSection status={dataStatus} onStatus={setDataStatus} />
        <CrashLogSection
          onRevealError={(text) => setDataStatus({ kind: "err", text })}
        />

        <footer className="dashboard-empty diag-footer">
          {entries.length} entr{entries.length === 1 ? "y" : "ies"} held in ring
          buffer (cap 500). Persisted across reloads via localStorage (last
          100).
        </footer>
      </div>
    </DiagnosticsOverlay>
  );
}

/**
 * Diagnostics overlay wrapper — splits the modal container out so the
 * a11y hook can own the ref + key handling without entangling the panel.
 */
function DiagnosticsOverlay({
  open,
  onClose,
  children,
}: {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open, onClose, containerRef: ref });
  return (
    <div
      className="dashboard-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Diagnostics"
      data-testid="diagnostics-panel"
      ref={ref}
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
    >
      {children}
    </div>
  );
}
