import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/tauri-api";
import type { AllModels } from "../../types";

/** A list younger than this is not read again when the dropdown is opened. */
const LIST_STALE_MS = 30_000;

/**
 * The installed models, read once at the start and again on `loadModels`.
 * `onError` gets what went wrong with a list, or null once all could be read.
 */
export function useModelList(onError: (text: string | null) => void) {
  const [models, setModels] = useState<AllModels>({ mlx: [], ollama: [] });
  // When the list was last read. Opening the dropdown fires both a mouse-down
  // and a focus, and each read asks Ollama for its list, which is not free.
  const lastLoadRef = useRef<number>(0);

  useEffect(() => {
    void loadModels(true);
  }, []);

  /** `force` is for when the list has changed, such as after a download. */
  async function loadModels(force = false) {
    // `performance.now()` is monotonic — immune to wall-clock jumps that
    // could otherwise make the cache look perpetually fresh or stale.
    const now = performance.now();
    if (!force && now - lastLoadRef.current < LIST_STALE_MS) {
      return; // cache still fresh; skip the redundant IPC
    }
    try {
      const m = await api.listAllModels();
      lastLoadRef.current = performance.now();
      setModels(m);
      // Surface backend-specific list errors as a short hint, not a hard error
      const hints: string[] = [];
      if (m.ollama_error) hints.push(`Ollama: ${m.ollama_error}`);
      if (m.mlx_error) hints.push(`MLX: ${m.mlx_error}`);
      onError(hints.length ? hints.join(" · ") : null);
    } catch (e) {
      onError(`Could not list installed models: ${e}`);
    }
  }

  return { models, loadModels };
}
