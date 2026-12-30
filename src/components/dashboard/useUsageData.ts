import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/tauri-api";
import type { DashboardSummary } from "../../types";

type WindowKey = "1h" | "24h" | "7d" | "all";

export const WINDOW_OPTIONS: {
  key: WindowKey;
  label: string;
  ms: number | null;
}[] = [
  { key: "1h", label: "1h", ms: 60 * 60 * 1000 },
  { key: "24h", label: "24h", ms: 24 * 60 * 60 * 1000 },
  { key: "7d", label: "7d", ms: 7 * 24 * 60 * 60 * 1000 },
  { key: "all", label: "All", ms: null },
];

const REFRESH_INTERVAL_MS = 30_000;

export interface ModelPerfRow {
  model: string;
  backend: string;
  samples: number;
  avg_tok_per_sec: number;
  avg_ttft_ms: number;
  last_ts: number;
}

/**
 * The numbers of the chosen time window. While `open` they are read again
 * every 30 s and when the window is shown again; each time `refreshStorage` is
 * called too.
 */
export function useUsageData(
  open: boolean,
  refreshStorage: () => void,
  onError: (text: string | null) => void,
) {
  const [windowKey, setWindowKey] = useState<WindowKey>("24h");
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [perfRows, setPerfRows] = useState<ModelPerfRow[]>([]);
  const [busy, setBusy] = useState(false);
  const timerRef = useRef<number | null>(null);
  // Out-of-order guard: rapid window switches (or the 30s interval racing a
  // manual switch) can resolve an older heavy summary after a newer one and
  // paint stale data. Drop any result that isn't the latest request.
  const refreshSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    refreshStorage();
    void api
      .modelPerfSummary()
      .then(setPerfRows)
      .catch(() => {});
    const seq = ++refreshSeqRef.current;
    setBusy(true);
    onError(null);
    try {
      const opt =
        WINDOW_OPTIONS.find((w) => w.key === windowKey) ??
        WINDOW_OPTIONS[WINDOW_OPTIONS.length - 1];
      const since = opt.ms == null ? null : Date.now() - opt.ms;
      const s = await api.agentDashboardSummary({
        since_ts: since,
        until_ts: null,
        limit: 10_000,
      });
      if (seq !== refreshSeqRef.current) return; // superseded by a newer refresh
      setSummary(s);
    } catch (e) {
      if (seq === refreshSeqRef.current) onError(String(e));
    } finally {
      if (seq === refreshSeqRef.current) setBusy(false);
    }
  }, [windowKey, refreshStorage, onError]);

  useEffect(() => {
    if (!open) return;
    void refresh();
    timerRef.current = window.setInterval(() => {
      // Up to 10,000 session rows: not while the window is hidden. It
      // refreshes when it is shown again.
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (timerRef.current != null) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [open, refresh]);

  return { windowKey, setWindowKey, summary, perfRows, busy, refresh };
}
