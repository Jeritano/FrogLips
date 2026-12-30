import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/tauri-api";
import type { GgufFile, ModelEntry } from "../../types";
import type { Source } from "./SourceSelect";

/**
 * What is on this Mac: Ollama and MLX models, and `.gguf` files. Read again
 * each time a download finishes. The files are first read when a source that
 * lists them is open, as the library's first one is, and again on each return.
 */
export function useInstalledModels(source: Source, finishedDownloads: number) {
  const [ollama, setOllama] = useState<ModelEntry[]>([]);
  const [mlx, setMlx] = useState<ModelEntry[]>([]);
  const [err, setErr] = useState<string | null>(null);
  // Until the first list is in, "nothing installed" would be a guess.
  const [scanning, setScanning] = useState(true);
  /** Locally-cached `.gguf` files, populated from `nativeListGgufFiles`. */
  const [gguf, setGguf] = useState<GgufFile[]>([]);
  const [ggufErr, setGgufErr] = useState<string | null>(null);

  async function refresh() {
    try {
      const all = await api.listAllModels();
      setOllama(all.ollama);
      setMlx(all.mlx);
      setErr(all.ollama_error ?? all.mlx_error ?? null);
    } catch (e) {
      setErr(String(e));
    } finally {
      setScanning(false);
    }
  }

  async function refreshGguf() {
    try {
      const list = await api.nativeListGgufFiles();
      setGguf(Array.isArray(list) ? list : []);
      setGgufErr(null);
    } catch (e) {
      setGgufErr(String(e));
    }
  }

  useEffect(() => {
    void refresh();
  }, []);
  useEffect(() => {
    if (source === "hf" || source === "installed") void refreshGguf();
  }, [source]);
  // A download finished, possibly one started before this opening.
  const seenFinished = useRef(finishedDownloads);
  useEffect(() => {
    if (seenFinished.current === finishedDownloads) return;
    seenFinished.current = finishedDownloads;
    void refresh();
    void refreshGguf();
  }, [finishedDownloads]);

  const ollamaIds = useMemo(() => new Set(ollama.map((m) => m.id)), [ollama]);
  const mlxIds = useMemo(() => new Set(mlx.map((m) => m.id)), [mlx]);

  return {
    ollama,
    ollamaIds,
    mlx,
    mlxIds,
    err,
    scanning,
    gguf,
    ggufErr,
    refresh,
    refreshGguf,
  };
}
