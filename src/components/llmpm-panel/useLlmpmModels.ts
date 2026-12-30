import { useCallback, useEffect, useState } from "react";
import {
  useSettingsGetter,
  useUpdateSettings,
} from "../../contexts/SettingsContext";
import { useTauriEvent } from "../../hooks/useTauriEvent";
import { api } from "../../lib/tauri-api";
import type { CustomBackend, LlmpmServeStatus } from "../../types";
import { readOp, setOp } from "./job";

const LLMPM_BACKEND_ID = "llmpm-local";

/**
 * The installed models and the running server, with installing, serving and
 * stopping. A served model is added to the custom backends, so that it can be
 * picked in the chat. `busyRepo` is the model of the running job.
 */
export function useLlmpmModels(busyRepo: string | null) {
  const [installed, setInstalled] = useState<
    { repo: string; backend: string }[]
  >([]);
  const [serveStatus, setServeStatus] = useState<LlmpmServeStatus | null>(null);

  // Read the freshest custom_backends at action time, and persist through the
  // central store so the change propagates to every consumer.
  const getSettings = useSettingsGetter();
  const updateSettings = useUpdateSettings();

  const refreshInstalled = useCallback(async () => {
    try {
      setInstalled(await api.llmpmInstalledModels());
    } catch {
      /* keep */
    }
  }, []);
  const refreshServe = useCallback(async () => {
    try {
      setServeStatus(await api.llmpmServeStatus());
    } catch {
      /* keep */
    }
  }, []);

  // On opening, and whenever an install or serve starts or ends (it may have
  // been started by an earlier opening).
  useEffect(() => {
    void refreshInstalled();
    void refreshServe();
  }, [busyRepo, refreshInstalled, refreshServe]);

  // While serving, poll status so a crashed/out-of-band-stopped server clears
  // the stale "Serving" banner instead of hanging until remount.
  useEffect(() => {
    if (!serveStatus?.serving) return;
    const t = setInterval(() => void refreshServe(), 8000);
    return () => clearInterval(t);
  }, [serveStatus?.serving, refreshServe]);

  useTauriEvent<{ repo: string; line: string }>(
    "llmpm-install-progress",
    (e) => {
      // A late line must not come back after the job has ended.
      if (e.payload?.line && readOp().busyRepo)
        setOp({ progress: e.payload.line });
    },
    [],
  );

  const install = useCallback(async (repo: string) => {
    setOp({ busyRepo: repo, error: null, progress: "Starting install…" });
    try {
      await api.llmpmInstall(repo, "Q4_K_M");
    } catch (err) {
      setOp({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      setOp({ busyRepo: null, progress: "" });
    }
  }, []);

  const serve = useCallback(
    async (repo: string) => {
      setOp({
        busyRepo: repo,
        error: null,
        progress: "Starting server (model load can take ~30–60s)…",
      });
      try {
        const status = await api.llmpmServe(repo);
        setServeStatus(status);
        if (status.base_url) {
          const settings = await getSettings();
          const existing: CustomBackend[] = settings.custom_backends ?? [];
          const cb: CustomBackend = {
            id: LLMPM_BACKEND_ID,
            name: `llmpm · ${repo.split("/").pop() ?? repo}`,
            base_url: status.base_url,
            model: repo,
            api_key: null,
            // The llmpm server runs on this Mac.
            allow_lan: true,
          };
          await updateSettings({
            custom_backends: [
              ...existing.filter((b) => b.id !== LLMPM_BACKEND_ID),
              cb,
            ],
          });
        }
      } catch (err) {
        setOp({ error: err instanceof Error ? err.message : String(err) });
      } finally {
        setOp({ busyRepo: null, progress: "" });
      }
    },
    [getSettings, updateSettings],
  );

  const stop = useCallback(async () => {
    setOp({ error: null });
    try {
      await api.llmpmStop();
      const settings = await getSettings();
      const existing: CustomBackend[] = settings.custom_backends ?? [];
      const next = existing.filter((b) => b.id !== LLMPM_BACKEND_ID);
      if (next.length !== existing.length) {
        await updateSettings({ custom_backends: next });
      }
      await refreshServe();
    } catch (err) {
      setOp({ error: err instanceof Error ? err.message : String(err) });
    }
  }, [refreshServe, getSettings, updateSettings]);

  return { installed, serveStatus, install, serve, stop };
}
