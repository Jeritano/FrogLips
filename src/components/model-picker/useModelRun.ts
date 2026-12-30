import { useCallback, useState } from "react";
import { useTauriEvent } from "../../hooks/useTauriEvent";
import { api } from "../../lib/tauri-api";
import type { ModelEntry, ServerStatus } from "../../types";
import { readyStatus, stoppedStatus } from "./status";
import type { ModelPick } from "./useModelPick";

/**
 * Payload of the `backend-gave-up` Tauri event — mirrors `BackendGaveUp` in
 * `src-tauri/src/backend_process.rs`. Emitted once auto-restart is exhausted
 * so the picker can offer actionable recovery instead of a dead-end terminal
 * status.
 */
export interface BackendGaveUp {
  model: string;
  backend: string;
  attempts: number;
  stderr_tail: string;
}

/**
 * Keep the pick for the next launch. The app itself does this for models it
 * starts through Ollama or MLX. A chat in its own window may not change
 * settings, so there this does nothing.
 */
function rememberPick(id: string, backend: string) {
  api.settingsSet({ last_model: id, last_backend: backend }).catch(() => {});
}

/**
 * Starting, stopping and switching the model. `onNativeLoaded` is called when
 * the built-in engine has loaded one; `onError` gets the reason something
 * failed, or null when a start begins.
 */
export function useModelRun({
  status,
  onStatusChange,
  pick,
  setPick,
  find,
  onError,
  onNativeLoaded,
}: {
  status: ServerStatus | null;
  onStatusChange: (s: ServerStatus) => void;
  pick: ModelPick;
  setPick: (pick: ModelPick) => void;
  find: (id: string, backend?: string | null) => ModelPick | null;
  onError: (text: string | null) => void;
  onNativeLoaded: () => void;
}) {
  const [busy, setBusy] = useState(false);
  // Native models load in-process (no host:port), so their progress only
  // surfaces via Tauri events rather than the polled ServerStatus.
  const [nativeLoading, setNativeLoading] = useState<string | null>(null);
  // Set from the `backend-gave-up` event emitted after auto-restart is
  // exhausted. Cleared on the next start or stop.
  const [gaveUp, setGaveUp] = useState<BackendGaveUp | null>(null);

  useTauriEvent<string>(
    "native-loading",
    useCallback((e) => setNativeLoading(e.payload), []),
  );
  useTauriEvent<string>("native-loaded", () => {
    setNativeLoading(null);
    onNativeLoaded();
  });
  // The backend emits `native-error` when an in-process load fails, so
  // "Loading · Native" ends then too.
  useTauriEvent<{ model?: string; error?: string }>("native-error", (e) => {
    setNativeLoading(null);
    if (e.payload?.error)
      onError(`Could not load native model: ${e.payload.error}`);
  });
  useTauriEvent<BackendGaveUp>(
    "backend-gave-up",
    useCallback((e) => {
      if (e.payload?.model) setGaveUp(e.payload);
    }, []),
  );

  /** Stop whatever runs, then start the given pick — one user gesture. */
  async function liveSwitch(next: ModelPick) {
    const { entry } = next;
    // If the target is still downloading, start() bails AFTER stop() and
    // leaves NOTHING running where a model was working. Check before tearing
    // down the current model.
    if (entry && (entry.backend === "mlx" || entry.backend === "native")) {
      try {
        if (await api.modelDownloadActive(entry.id)) {
          onError(
            `"${entry.id}" is still downloading — it'll be ready to Start once the pull finishes.`,
          );
          // The old model keeps running, so show it again. `pick` is still the
          // one from before this choice.
          const running = status?.model && find(status.model, status.backend);
          setPick(running || pick);
          return;
        }
      } catch {
        // Non-fatal: fall through — start()/the Rust gate still backstop.
      }
    }
    await stop();
    await start(next);
  }

  /** Start the given (or currently-selected) pick. Returns true when the
   *  backend actually came up. */
  async function start({ entry, custom }: ModelPick = pick): Promise<boolean> {
    // Custom cloud backend: no local process to start — synthesize a
    // ready status. `model` carries the backend id so `useChatSend`'s
    // custom dispatch can resolve it; the chat header shows the friendly
    // name via the running pill text.
    if (custom) {
      onStatusChange(readyStatus(custom.id, "custom"));
      rememberPick(custom.id, "custom");
      return true;
    }
    if (!entry) return false;
    // Don't start (or auto-start-on-select) a local model that is still being
    // pulled — launching the backend would spawn a SECOND HuggingFace download
    // racing the in-flight pull and corrupt it. The Rust side enforces this too
    // (backend_process::start refuses), but checking here avoids the failed
    // spawn and shows a gentle "still downloading" notice instead of an error.
    if (entry.backend === "mlx" || entry.backend === "native") {
      try {
        if (await api.modelDownloadActive(entry.id)) {
          onError(
            `"${entry.id}" is still downloading — it'll be ready to Start once the pull finishes.`,
          );
          return false;
        }
      } catch {
        // Non-fatal: if the check itself fails, fall through — the Rust gate
        // still backstops the race.
      }
    }
    setBusy(true);
    onError(null);
    // A fresh start attempt supersedes any prior gave-up recovery panel.
    setGaveUp(null);
    try {
      if (entry.backend === "native") {
        await api.nativeLoadModel(entry.id);
        // Native runs in-process, no host:port.
        onStatusChange(readyStatus(entry.id, "native"));
        rememberPick(entry.id, "native");
        return true;
      }
      const s = await api.startServer(entry.id, entry.backend);
      onStatusChange(s);
      // startServer can resolve with a non-running status when the backend
      // process failed to come up — surface last_error so the user sees why.
      if (!s.running) {
        onError(
          s.last_error
            ? `Could not start ${entry.backend}: ${s.last_error}`
            : `${entry.backend} did not start. Check that the backend is installed and the model "${entry.id}" exists.`,
        );
      }
      return !!s.running;
    } catch (e) {
      onError(
        `Could not start "${entry.id}" on ${entry.backend}: ${e}. Press Start to retry.`,
      );
      // A failed native load rejects here; clear the in-process loading
      // spinner so it doesn't hang on "loading · native".
      setNativeLoading(null);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    setBusy(true);
    setGaveUp(null);
    try {
      if (status?.backend === "custom" || status?.backend === "openrouter") {
        // No local process — just clear the synthesized status.
        onStatusChange(stoppedStatus());
      } else if (status?.backend === "native") {
        await api.nativeUnloadModel();
        onStatusChange(stoppedStatus());
      } else {
        await api.stopServer();
        onStatusChange(await api.serverStatus());
      }
    } catch (e) {
      onError(`Could not stop the model: ${e}`);
    } finally {
      setBusy(false);
    }
  }

  /** Pick a model and start it: the model again, or a smaller one. */
  async function startEntry(entry: ModelEntry) {
    const next = { entry, custom: null };
    setPick(next);
    await start(next);
  }

  return {
    busy,
    nativeLoading,
    gaveUp,
    dismissGaveUp: () => setGaveUp(null),
    start,
    stop,
    liveSwitch,
    startEntry,
  };
}
