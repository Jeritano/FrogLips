import { useEffect, useRef, useState } from "react";
import { useEvent } from "../../hooks/useEvent";
import { api } from "../../lib/tauri-api";
/** A type only: the Hugging Face view itself must stay a lazy chunk. */
import type { HfTreeEntry } from "../HuggingFaceLibraryView";

/**
 * The `.gguf` files of the Hugging Face repos whose list is open: repo id →
 * its files, "loading", or why they could not be read.
 */
export function useGgufTrees() {
  const [trees, setTrees] = useState<
    Map<string, HfTreeEntry[] | "loading" | { error: string }>
  >(new Map());

  // Closing the library stops every request still on its way.
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  async function load(repoId: string) {
    setTrees((m) => new Map([...m, [repoId, "loading"]]));
    // Made on first use, so nobody pays for it before asking for files.
    if (!abortRef.current) {
      abortRef.current = new AbortController();
    }
    const signal = abortRef.current.signal;
    try {
      const data = (await api.hfRepoFiles(repoId, signal)) as HfTreeEntry[];
      // Filter to GGUF leaves only — directories and sidecar files (README.md,
      // config.json, tokenizer.json) just clutter the row.
      const ggufs = (Array.isArray(data) ? data : []).filter(
        (e) => e.type === "file" && /\.gguf$/i.test(e.path),
      );
      // The list may have been closed while it was loading.
      setTrees((m) => (m.has(repoId) ? new Map(m).set(repoId, ggufs) : m));
    } catch (e) {
      // The library was closed: nobody is left to tell.
      if (signal.aborted) return;
      const msg = e instanceof Error ? e.message : String(e);
      setTrees((m) =>
        m.has(repoId) ? new Map(m).set(repoId, { error: msg }) : m,
      );
    }
  }

  /** Open or close a repo's list. Never changes: the result cards are
   *  memoized. */
  const toggle = useEvent((repoId: string) => {
    if (!trees.has(repoId)) {
      void load(repoId);
      return;
    }
    setTrees((m) => {
      const n = new Map(m);
      n.delete(repoId);
      return n;
    });
  });

  return { trees, toggle };
}
