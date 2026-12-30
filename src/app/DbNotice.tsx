import { useEffect, useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import { api } from "../lib/tauri-api";

export interface DbTrouble {
  kind: "unavailable" | "recovered";
  detail: string;
}

/**
 * Whether the database could not be opened at start-up (disk full, no
 * permission), or was damaged and replaced by a new one. Without a database the
 * app barely works, so that counts first. Both are settled when the app starts,
 * so this asks once.
 *
 * The question may wait for the database to open and hold up what is asked
 * after it: call this after the other start-up work.
 */
export function useDbTrouble(): DbTrouble | null {
  const [trouble, setTrouble] = useState<DbTrouble | null>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const unavailable = await api.dbUnavailableNotice();
        if (cancelled) return;
        if (unavailable) {
          setTrouble({ kind: "unavailable", detail: unavailable });
          return;
        }
        const recovered = await api.dbRecoveryNotice();
        if (cancelled) return;
        if (recovered) setTrouble({ kind: "recovered", detail: recovered });
      } catch {
        /* observational — no banner on a transient IPC failure */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return trouble;
}

/** Banner across the top of the window, until dismissed. */
export function DbNotice({ trouble }: { trouble: DbTrouble | null }) {
  const [dismissed, setDismissed] = useState(false);
  if (!trouble || dismissed) return null;
  return (
    <div
      className="db-startup-banner"
      role="alert"
      data-testid="db-startup-banner"
      data-kind={trouble.kind}
      style={{
        // Over the layout, not in it: the grid (sidebar | main) stays put.
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        padding: "8px 12px",
        background: "var(--warn-bg)",
        borderBottom: "1px solid var(--warn-border)",
        backdropFilter: "blur(8px)",
        color: "var(--text, inherit)",
        fontSize: 13,
        zIndex: 1000,
      }}
    >
      <AlertTriangle
        size={15}
        aria-hidden="true"
        style={{ flexShrink: 0, marginTop: 1, color: "var(--warn-fg)" }}
      />
      <div style={{ flex: 1, minWidth: 0 }}>
        {trouble.kind === "unavailable" ? (
          <>
            <strong>Database unavailable.</strong> Froglips couldn't open its
            local database, so history and memory are disabled this session.{" "}
            <span style={{ opacity: 0.85, wordBreak: "break-word" }}>
              {trouble.detail}
            </span>
          </>
        ) : (
          <>
            <strong>Database recovered.</strong> A corrupt database was found
            on startup and moved aside; a fresh one was created. Your previous
            data is preserved at{" "}
            <span style={{ opacity: 0.85, wordBreak: "break-word" }}>
              {trouble.detail}
            </span>
            .
          </>
        )}
      </div>
      <button
        type="button"
        data-testid="db-startup-banner-dismiss"
        aria-label="Dismiss database notice"
        onClick={() => setDismissed(true)}
        style={{
          flexShrink: 0,
          background: "transparent",
          border: "none",
          color: "inherit",
          cursor: "pointer",
          padding: 2,
          opacity: 0.7,
        }}
      >
        <X size={15} />
      </button>
    </div>
  );
}
