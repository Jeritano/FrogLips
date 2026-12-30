import { useState } from "react";
import { api } from "../../lib/tauri-api";
import { useTwoClickConfirm } from "../../lib/use-two-click-confirm";
import { clearDone, clearError, setError } from "./downloads";

interface Options {
  /** Read the installed models again. */
  refresh: () => Promise<void>;
  /** Read the `.gguf` files on disk again. */
  refreshGguf: () => Promise<void>;
  /** Tell the rest of the app that the installed models changed. */
  onRemoved: () => void;
}

/**
 * Deletes a model or a GGUF file from disk after a second click
 * (window.confirm() is disabled in Tauri 2's webview). GGUF files are known by
 * `gguf:${repo}/${file}`, so they cannot be mistaken for a model id.
 */
export function useModelRemoval({ refresh, refreshGguf, onRemoved }: Options) {
  /** Id being deleted. */
  const [deleting, setDeleting] = useState<string | null>(null);
  const confirm = useTwoClickConfirm();

  function requestRemove(id: string, backend: "ollama" | "mlx") {
    confirm.request(id, () => void remove(id, backend));
  }

  async function remove(id: string, backend: "ollama" | "mlx") {
    setDeleting(id);
    clearError(id);
    try {
      if (backend === "ollama") {
        await api.deleteOllamaModel(id);
      } else {
        await api.deleteMlxModel(id);
      }
      await refresh();
      onRemoved();
      clearDone(id);
    } catch (e) {
      setError(id, e);
    } finally {
      setDeleting(null);
    }
  }

  function requestRemoveGguf(repo: string, filename: string) {
    const id = `gguf:${repo}/${filename}`;
    confirm.request(id, () => void removeGguf(repo, filename));
  }

  async function removeGguf(repo: string, filename: string) {
    const id = `gguf:${repo}/${filename}`;
    setDeleting(id);
    clearError(id);
    try {
      await api.nativeDeleteGguf(repo, filename);
      await refreshGguf();
      onRemoved();
    } catch (e) {
      setError(id, e);
    } finally {
      setDeleting(null);
    }
  }

  return {
    deleting,
    /** Id clicked once; the next click deletes it. */
    confirmDelete: confirm.armed,
    requestRemove,
    requestRemoveGguf,
  };
}
