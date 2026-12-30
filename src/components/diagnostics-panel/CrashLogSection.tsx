import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/tauri-api";
import { EmptyState } from "../EmptyState";

interface Props {
  /** The log folder could not be opened. */
  onRevealError: (text: string) => void;
}

/** The local crash log, read when the page opens and on Refresh. */
export function CrashLogSection({ onRevealError }: Props) {
  // `null` while loading, "" when no crashes are recorded.
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    setText(null);
    try {
      const log = await api.readCrashLog();
      setText(typeof log === "string" ? log : "");
    } catch (err) {
      setText("");
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Opens the data folder (`~/.local-llm-app`) in Finder, so that someone
  // reporting a bug can attach app.log / crash.log / diag.log.
  async function revealLogs() {
    try {
      await api.revealLogDir();
    } catch (err) {
      onRevealError(
        `Open log folder failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return (
    <section className="dashboard-card diag-crash" data-testid="diag-crash">
      <div className="diag-crash-head">
        <h3>Crash log</h3>
        <button
          type="button"
          data-testid="diag-reveal-logs"
          onClick={() => void revealLogs()}
          title="Open the log folder (~/.local-llm-app) in Finder"
        >
          Open log folder
        </button>
        <button
          type="button"
          data-testid="diag-crash-refresh"
          onClick={() => void refresh()}
          title="Re-read the local crash log"
        >
          Refresh
        </button>
      </div>
      {text === null ? (
        <div className="dashboard-empty">Loading crash log…</div>
      ) : text.length === 0 ? (
        <EmptyState
          heading="No crashes recorded"
          sub="The local crash log is empty — nothing has crashed."
          data-testid="diag-crash-empty"
        />
      ) : (
        <pre
          className="diag-detail diag-crash-log"
          data-testid="diag-crash-log"
        >
          {text}
        </pre>
      )}
      {error && text?.length === 0 && (
        <div className="diag-crash-note" data-testid="diag-crash-note">
          Crash log unavailable: {error}
        </div>
      )}
    </section>
  );
}
