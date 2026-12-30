import { useEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api } from "../../lib/tauri-api";
import { logDiag } from "../../lib/diagnostics";
import type { OllamaPullProgress } from "../../types";
import type { StarterModel } from "./starters";

export type StarterDownload = ReturnType<typeof useStarterDownload>;

/**
 * Downloads a starter model, one at a time, then makes it the last-used model
 * and starts it. Held by the wizard, so going back a step keeps a running
 * download on screen.
 */
export function useStarterDownload() {
  const [downloading, setDownloading] = useState<StarterModel | null>(null);
  const [downloadErr, setDownloadErr] = useState<string | null>(null);
  const [downloaded, setDownloaded] = useState<StarterModel | null>(null);

  // Live progress of an Ollama pull, for the card being downloaded.
  const [pullProgress, setPullProgress] = useState<OllamaPullProgress | null>(
    null,
  );
  useEffect(() => {
    let off: UnlistenFn | undefined;
    let stop = false;
    (async () => {
      try {
        off = await listen<OllamaPullProgress>("ollama-pull-progress", (e) => {
          if (!stop) setPullProgress(e.payload);
        });
        // Closed while subscribing: the cleanup had nothing to call yet.
        if (stop) off();
      } catch {
        // non-Tauri test env — label just stays static
      }
    })();
    return () => {
      stop = true;
      off?.();
    };
  }, []);

  // A download outlives the wizard. Once it is closed, its end must not
  // change the last-used model or start a server.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function download(m: StarterModel) {
    setDownloading(m);
    setDownloadErr(null);
    try {
      if (m.backend === "native") {
        // `pullHfModel` needs the `hf` command-line tool, which a Mac with
        // nothing installed does not have. `nativeLoadModel` downloads the
        // weights in-process AND warms the model, so this one call is both
        // the download and the start. Awaited, so a failure shows on the card
        // page instead of silently leaving the user to press Start.
        await api.nativeLoadModel(m.id);
      } else if (m.pull === "ollama") {
        await api.pullOllamaModel(m.id);
      } else {
        await api.pullHfModel(m.id);
      }
      if (!mountedRef.current) return;
      // Persist as last-selected so the model picker picks it up after
      // wizard closes.
      await api
        .settingsSet({ last_model: m.id, last_backend: m.backend })
        .catch((err) => {
          logDiag({
            level: "info",
            source: "setup-wizard",
            message:
              "settingsSet(last_model) failed after download — not fatal",
            detail: err,
          });
        });
      // Start the model now, so the first message has something to talk to.
      // Native is already loaded, so only ollama/mlx need it. Not awaited: the
      // server-status events update the picker and header as it comes up, and
      // after a failure the user can still press Start.
      if (m.backend !== "native" && mountedRef.current) {
        void Promise.resolve(api.startServer(m.id, m.backend)).catch((err) => {
          logDiag({
            level: "warn",
            source: "setup-wizard",
            message: `auto-start after wizard download failed for ${m.id} (${m.backend}) — user can press Start manually`,
            detail: err,
          });
        });
      }
      setDownloaded(m);
    } catch (err) {
      setDownloadErr(String(err));
    } finally {
      setDownloading(null);
    }
  }

  return { downloading, downloadErr, downloaded, pullProgress, download };
}
