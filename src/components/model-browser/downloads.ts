/**
 * Downloads outlive the open library (nothing can list the running ones), so
 * their state is kept here: closing and reopening it still shows progress and
 * Stop.
 */
import { useSyncExternalStore } from "react";
import { useTauriEvent } from "../../hooks/useTauriEvent";
import { api } from "../../lib/tauri-api";
import type { GgufDownloadProgress, OllamaPullProgress } from "../../types";

interface Downloads {
  /** Model id being pulled; one at a time. */
  pulling: string | null;
  /** Live progress of an ollama pull. */
  ollamaProgress: OllamaPullProgress | null;
  /** Model ids that finished pulling this session. */
  done: Set<string>;
  /** Id → why its download or removal failed. */
  errors: Map<string, string>;
  /** `${repo}/${filename}` of GGUF files being downloaded. */
  ggufDownloading: Set<string>;
  /** Their live progress, by the same key. */
  ggufProgress: Map<string, GgufDownloadProgress>;
  /** Counts finished downloads, so an open library re-reads what is installed. */
  finished: number;
}

let downloads: Downloads = {
  pulling: null,
  ollamaProgress: null,
  done: new Set(),
  errors: new Map(),
  ggufDownloading: new Set(),
  ggufProgress: new Map(),
  finished: 0,
};
const downloadListeners = new Set<() => void>();
function subscribeDownloads(fn: () => void) {
  downloadListeners.add(fn);
  return () => {
    downloadListeners.delete(fn);
  };
}
const readDownloads = () => downloads;

/** A state setter for one field of the shared download state. */
function downloadSetter<K extends keyof Downloads>(key: K) {
  return (
    next: Downloads[K] | ((prev: Downloads[K]) => Downloads[K]),
  ): void => {
    const value =
      typeof next === "function" ? next(downloads[key]) : (next as Downloads[K]);
    downloads = { ...downloads, [key]: value };
    downloadListeners.forEach((fn) => fn());
  };
}
const setPulling = downloadSetter("pulling");
const setOllamaProgress = downloadSetter("ollamaProgress");
const setDone = downloadSetter("done");
const setErrors = downloadSetter("errors");
const setGgufDownloading = downloadSetter("ggufDownloading");
const setGgufProgress = downloadSetter("ggufProgress");
const setFinished = downloadSetter("finished");

/** The shared download state, kept up to date while a library is open. */
export function useDownloads(): Downloads {
  // Progress events, for downloads started on any tab or an earlier opening.
  useTauriEvent<GgufDownloadProgress>("gguf-download-progress", (e) => {
    const p = e.payload;
    setGgufProgress((m) => new Map(m).set(`${p.repo}/${p.filename}`, p));
  });
  // One ollama pull runs at a time, so a single latest payload is enough; the
  // active card matches it by `name`.
  useTauriEvent<OllamaPullProgress>("ollama-pull-progress", (e) => {
    setOllamaProgress(e.payload);
  });
  return useSyncExternalStore(subscribeDownloads, readDownloads);
}

/** Record why the download or removal of `id` failed. */
export function setError(id: string, e: unknown) {
  setErrors((m) => new Map([...m, [id, String(e)]]));
}

export function clearError(id: string) {
  setErrors((m) => {
    const n = new Map(m);
    n.delete(id);
    return n;
  });
}

/** A removed model can be downloaded again, so it is no longer "done". */
export function clearDone(id: string) {
  setDone((s) => {
    const n = new Set(s);
    n.delete(id);
    return n;
  });
}

/** Download a model from Ollama or Hugging Face. `onPulled` runs once it is on
 *  disk. */
export async function pullModel(
  id: string,
  from: "ollama" | "hf",
  onPulled: () => void,
) {
  setPulling(id);
  clearError(id);
  try {
    if (from === "ollama") {
      await api.pullOllamaModel(id);
    } else {
      await api.pullHfModel(id);
    }
    setDone((s) => new Set([...s, id]));
    setFinished((n) => n + 1);
    onPulled();
  } catch (e) {
    setError(id, e);
  } finally {
    setPulling(null);
    setOllamaProgress(null);
  }
}

/** Download one GGUF file. `refreshFiles` reads the files on disk again before
 *  the file stops showing as downloading; then `onPulled` runs. */
export async function downloadGguf(
  repoId: string,
  filename: string,
  refreshFiles: () => Promise<void>,
  onPulled: () => void,
) {
  const key = `${repoId}/${filename}`;
  setGgufDownloading((s) => new Set([...s, key]));
  clearError(key);
  try {
    await api.agentNativeDownloadGguf(repoId, filename);
    await refreshFiles();
    setFinished((n) => n + 1);
    onPulled();
  } catch (e) {
    setError(key, e);
  } finally {
    setGgufDownloading((s) => {
      const n = new Set(s);
      n.delete(key);
      return n;
    });
    // A later download of this file starts from nothing.
    setGgufProgress((m) => {
      const n = new Map(m);
      n.delete(key);
      return n;
    });
  }
}
