import { useRef } from "react";
import { useTauriEvent } from "../hooks/useTauriEvent";
import { logDiag } from "../lib/diagnostics";
import type { ServerStatus } from "../types";

/** What the backend tells the window without being asked. */
export function useBackendEvents({
  setStatus,
  onError,
  onConversationsChanged,
}: {
  setStatus: (s: ServerStatus) => void;
  onError: (message: string) => void;
  onConversationsChanged: () => void;
}): void {
  // A crash, restart or failed start comes as `last_error`, and is repeated
  // with every status after it: shown once.
  const lastError = useRef<string | null>(null);
  useTauriEvent<ServerStatus>("server-status", (e) => {
    setStatus(e.payload);
    const le = e.payload.last_error ?? null;
    if (le && le !== lastError.current) {
      lastError.current = le;
      onError(le);
    } else if (!le) {
      lastError.current = null;
    }
  });

  // Sent whenever a saved chat changes, such as when its first message gives
  // it a title.
  useTauriEvent<number>("conversation-updated", onConversationsChanged);

  // Rust-side warnings (MCP, project knowledge, agent) go into the same list as
  // the window's own.
  useTauriEvent<{
    level: "info" | "warn" | "error";
    source: string;
    message: string;
    detail?: unknown;
  }>("app-diagnostics", (e) => {
    const p = e.payload;
    if (!p) return;
    logDiag({
      level: p.level === "error" || p.level === "warn" ? p.level : "info",
      source: typeof p.source === "string" ? p.source : "rust",
      message: typeof p.message === "string" ? p.message : "",
      detail: p.detail,
    });
  });
}
