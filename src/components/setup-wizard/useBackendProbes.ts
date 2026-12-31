import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/tauri-api";
import { logDiag } from "../../lib/diagnostics";

export type BackendKey = "native" | "mlx" | "ollama";

export interface BackendProbe {
  key: BackendKey;
  label: string;
  /** undefined = probing; true/false = result. */
  available: boolean | undefined;
  /** Hint shown under the row name (one line). */
  hint: string;
  /** What the install button does. null = no install action (already shipped). */
  installAction:
    | { kind: "url"; url: string }
    | { kind: "inline"; text: string }
    | null;
  /**
   * The recommended zero-install starting point. Renders a "Start here — no
   * install" badge so a brand-new user reaches for the backend that needs no
   * setup (native) before the ones that require pip/daemons.
   */
  lead?: boolean;
}

/** The Ollama row's text while it is not "installed but stopped". */
const OLLAMA_ROW: Pick<BackendProbe, "hint" | "installAction"> = {
  hint: "Daemon at localhost:11434. Standalone install.",
  installAction: { kind: "url", url: "https://ollama.com/download" },
};

/**
 * Which backends this Mac has. Checked on mount, on `recheck`, and every 3 s
 * while `watching`: people install Ollama in another window and come back.
 */
export function useBackendProbes(watching: boolean) {
  const [probes, setProbes] = useState<BackendProbe[]>([
    {
      key: "native",
      label: "Native (built-in)",
      available: undefined,
      hint: "Ships with the app on Apple Silicon. No install needed.",
      installAction: null,
      lead: true,
    },
    {
      key: "mlx",
      label: "MLX (Python)",
      available: undefined,
      hint: "Apple's MLX framework, installed via pip.",
      installAction: {
        kind: "inline",
        text: "Run in Terminal: python3 -m venv ~/.venvs/mlx && ~/.venvs/mlx/bin/pip install mlx-lm. For the newest models and models that see images, also: python3 -m venv ~/.venvs/mlx-vlm && ~/.venvs/mlx-vlm/bin/pip install mlx-vlm==0.8.6",
      },
    },
    {
      key: "ollama",
      label: "Ollama",
      available: undefined,
      ...OLLAMA_ROW,
    },
  ]);

  // Ref mirror of probe state for the re-poll interval (registered with
  // stable deps; needs latest without re-subscribing).
  const probesRef = useRef(probes);
  useEffect(() => {
    probesRef.current = probes;
  }, [probes]);

  const runProbes = useCallback((cancelledRef: { current: boolean }) => {
    const cancelled = () => cancelledRef.current;
    const tasks: Array<Promise<void>> = [
      api
        .nativeSupported()
        .then((v) => {
          if (!cancelled()) updateProbe("native", v);
        })
        .catch((err) => {
          logDiag({
            level: "info",
            source: "setup-wizard",
            message: "native_supported probe failed — treating as unavailable",
            detail: err,
          });
          if (!cancelled()) updateProbe("native", false);
        }),
      api
        .mlxProbe()
        .then((v) => {
          if (!cancelled()) updateProbe("mlx", v);
        })
        .catch((err) => {
          logDiag({
            level: "info",
            source: "setup-wizard",
            message: "mlx_probe failed — treating as unavailable",
            detail: err,
          });
          if (!cancelled()) updateProbe("mlx", false);
        }),
      api
        .ollamaStatus()
        .then((s) => {
          if (cancelled()) return;
          if (s === "stopped") {
            // Installed but daemon not running — tell the user to START it, not
            // re-download it (the most common Ollama cold state).
            setProbes((prev) =>
              prev.map((p) =>
                p.key === "ollama"
                  ? {
                      ...p,
                      available: false,
                      hint: "Installed, but the daemon isn't running.",
                      installAction: {
                        kind: "inline",
                        text: "Open the Ollama app, or run in Terminal: ollama serve",
                      },
                    }
                  : p,
              ),
            );
          } else {
            updateProbe("ollama", s === "running");
          }
        })
        .catch((err) => {
          logDiag({
            level: "info",
            source: "setup-wizard",
            message: "ollama_status failed — treating as unavailable",
            detail: err,
          });
          if (!cancelled()) updateProbe("ollama", false);
        }),
    ];
    return Promise.all(tasks);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const ref = { current: false };
    void runProbes(ref);
    return () => {
      ref.current = true;
    };
  }, [runProbes]);

  // Look again every 3 s: the status flips to Available the moment a
  // just-installed backend comes up.
  useEffect(() => {
    if (!watching) return;
    const ref = { current: false };
    const t = setInterval(() => {
      // Each probe round spawns `mlx_lm.server --help` (a Python
      // interpreter): not while the window is hidden, and not once every
      // backend reads Available (nothing left to flip).
      if (document.visibilityState !== "visible") return;
      if (probesRef.current.every((p) => p.available === true)) return;
      void runProbes(ref);
    }, 3000);
    return () => {
      ref.current = true;
      clearInterval(t);
    };
  }, [watching, runProbes]);

  function updateProbe(key: BackendKey, available: boolean) {
    setProbes((prev) =>
      prev.map((p) =>
        p.key === key
          ? { ...p, ...(key === "ollama" ? OLLAMA_ROW : null), available }
          : p,
      ),
    );
  }

  function recheck() {
    const ref = { current: false };
    void runProbes(ref);
  }

  return { probes, recheck };
}
