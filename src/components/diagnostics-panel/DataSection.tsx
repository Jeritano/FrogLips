import { useCallback, useState } from "react";
import { api } from "../../lib/tauri-api";
import { logDiag } from "../../lib/diagnostics";
import { useTwoClickConfirm } from "../../lib/use-two-click-confirm";
import { describeImport } from "./describe-import";

export interface DataStatus {
  kind: "ok" | "err";
  text: string;
}

interface Props {
  /** The line under the buttons that says how the last action went. */
  status: DataStatus | null;
  onStatus: (status: DataStatus | null) => void;
}

/** Backup, export, import, the diagnostics bundle and the issue page. */
export function DataSection({ status, onStatus }: Props) {
  // One action at a time: the buttons lock while it runs.
  const [busy, setBusy] = useState(false);
  // Import adds data, so it asks twice before the file picker.
  const importConfirm = useTwoClickConfirm();

  // Run a write-side data op: prompt for a save path, invoke `run(path)`, and
  // report inline. A null pick (dialog cancelled) is a silent no-op.
  const runSave = useCallback(
    async (
      label: string,
      defaultName: string,
      filters: { name: string; extensions: string[] }[],
      run: (path: string) => Promise<void>,
    ) => {
      onStatus(null);
      let dest: string | null = null;
      try {
        const { save } = await import("@tauri-apps/plugin-dialog");
        dest = await save({ defaultPath: defaultName, filters, title: label });
      } catch (err) {
        onStatus({
          kind: "err",
          text: `${label} failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      if (!dest) return;
      setBusy(true);
      try {
        await run(dest);
        onStatus({ kind: "ok", text: `${label} written to ${dest}` });
      } catch (err) {
        onStatus({
          kind: "err",
          text: `${label} failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        setBusy(false);
      }
    },
    [onStatus],
  );

  const handleBackup = useCallback(() => {
    void runSave(
      "Database backup",
      "froglips-backup.db",
      [{ name: "SQLite database", extensions: ["db"] }],
      (path) => api.backupDatabase(path),
    );
  }, [runSave]);

  const handleExport = useCallback(() => {
    void runSave(
      "Data export",
      "froglips-export.json",
      [{ name: "JSON", extensions: ["json"] }],
      (path) => api.exportData(path),
    );
  }, [runSave]);

  const handleExportBundle = useCallback(() => {
    void runSave(
      "Diagnostics bundle",
      "froglips-diagnostics.zip",
      [{ name: "Zip archive", extensions: ["zip"] }],
      (path) => api.exportDiagnosticsBundle(path),
    );
  }, [runSave]);

  // Import is destructive-adjacent (adds rows) — gate it behind a two-click
  // confirm, then open a file picker and merge the chosen JSON export.
  const handleImport = useCallback(() => {
    importConfirm.request("import", () => {
      void (async () => {
        onStatus(null);
        let src: string | null = null;
        try {
          const { open } = await import("@tauri-apps/plugin-dialog");
          const res = await open({
            multiple: false,
            directory: false,
            filters: [{ name: "JSON", extensions: ["json"] }],
            title: "Import data",
          });
          src = Array.isArray(res) ? (res[0] ?? null) : res;
        } catch (err) {
          onStatus({
            kind: "err",
            text: `Import failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
        if (!src) return;
        setBusy(true);
        try {
          const sum = await api.importData(src);
          onStatus({ kind: "ok", text: describeImport(src, sum) });
        } catch (err) {
          onStatus({
            kind: "err",
            text: `Import failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        } finally {
          setBusy(false);
        }
      })();
    });
  }, [importConfirm, onStatus]);

  return (
    <section className="dashboard-card diag-data" data-testid="diag-data">
      <div className="diag-data-head">
        <h3>Data</h3>
      </div>
      <div className="diag-data-actions">
        <button
          type="button"
          data-testid="diag-data-backup"
          onClick={handleBackup}
          disabled={busy}
          title="Write a single-file copy of the local database"
        >
          Back up database
        </button>
        <button
          type="button"
          data-testid="diag-data-export"
          onClick={handleExport}
          disabled={busy}
          title="Export conversations, messages and memory as JSON"
        >
          Export data (JSON)
        </button>
        <button
          type="button"
          data-testid="diag-data-import"
          onClick={handleImport}
          disabled={busy}
          title="Additively import a JSON data export (two-click confirm)"
          className={
            importConfirm.armed === "import"
              ? "diag-clear-armed"
              : undefined
          }
        >
          {importConfirm.labelFor("import", "Import data")}
        </button>
        <button
          type="button"
          data-testid="diag-data-bundle"
          onClick={handleExportBundle}
          disabled={busy}
          title="Export a diagnostics bundle for bug reports"
        >
          Export diagnostics bundle
        </button>
        <a
          className="diag-report-link"
          href="https://github.com/Jeritano/FrogLips/issues/new"
          onClick={(e) => {
            // The webview does not follow links itself.
            e.preventDefault();
            void api.openExternal(e.currentTarget.href).catch((err) =>
              logDiag({
                level: "warn",
                source: "diagnostics",
                message: "couldn't open the issue page",
                detail: err,
              }),
            );
          }}
          title="Open a new issue on GitHub. The diagnostics bundle masks keys and personal fields; review it before attaching."
        >
          Report an issue ↗
        </a>
      </div>
      {status && (
        <div
          className={
            status.kind === "err"
              ? "dashboard-error diag-data-status"
              : "diag-data-status"
          }
          data-testid="diag-data-status"
          role="status"
        >
          {status.text}
        </div>
      )}
    </section>
  );
}
