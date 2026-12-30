import { useEffect, useState } from "react";
import { api } from "../../../lib/tauri-api";
import type { ModelEntry } from "../../../types";

/** Whether the list is still being read, was read, or could not be. */
export type ModelsState = "loading" | "ok" | "error";

/** The models installed on this Mac, read once when the form opens. */
export function useInstalledModels() {
  const [models, setModels] = useState<ModelEntry[]>([]);
  const [modelsState, setModelsState] = useState<ModelsState>("loading");

  useEffect(() => {
    let cancelled = false;
    setModelsState("loading");
    api
      .listAllModels()
      .then((m) => {
        if (cancelled) return;
        // The built-in engine's models are in the MLX list too. They come last,
        // so an older card without a backend keeps running where it did.
        setModels([...m.mlx, ...m.ollama, ...(m.native ?? [])]);
        setModelsState("ok");
      })
      .catch(() => {
        if (cancelled) return;
        setModels([]);
        setModelsState("error");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return { models, modelsState };
}
