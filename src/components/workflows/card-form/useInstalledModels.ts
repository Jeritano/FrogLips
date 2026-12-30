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
        setModels([...m.mlx, ...m.ollama]);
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
