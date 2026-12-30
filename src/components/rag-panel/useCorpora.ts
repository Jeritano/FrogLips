import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api } from "../../lib/tauri-api";
import type { RagCorpusInfo } from "../../types";

/**
 * The indexed folders, and which of them changed on disk since. `onError` gets
 * the reason a list could not be read, or null once it could.
 */
export function useCorpora(onError: (text: string | null) => void) {
  const [corpora, setCorpora] = useState<RagCorpusInfo[]>([]);
  // Per-corpus staleness, keyed by name. Loaded lazily AFTER the (cheap) list
  // call — `rag_list_corpora` deliberately omits staleness (computing it walks
  // every corpus root), so we fetch `rag_corpus_stale` once per corpus off the
  // render path. `undefined` = not yet known; the badge only shows on `true`.
  const [stale, setStale] = useState<Record<string, boolean>>({});

  const refresh = useCallback(async () => {
    try {
      const list = await api.ragListCorpora();
      setCorpora(Array.isArray(list) ? list : []);
      onError(null);
    } catch (e) {
      onError(String(e));
    }
  }, [onError]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Lazily resolve each corpus's staleness once the list lands. Runs off the
  // render path, one corpus at a time, and is fully best-effort: any failure
  // (e.g. the command not present on an older backend) leaves that corpus's
  // badge simply unshown rather than surfacing an error. A stable
  // corpora-names key keeps this from re-firing on unrelated state changes.
  // Indexed again since the running check began, so its answer may be old.
  const freshSince = useRef(new Set<string>());
  const corpusNamesKey = corpora.map((c) => c.name).join("\u0000");
  useEffect(() => {
    let cancelled = false;
    freshSince.current.clear();
    (async () => {
      const next: Record<string, boolean> = {};
      for (const c of corpora) {
        try {
          // Compares file dates and sizes only, so it is cheap.
          next[c.name] = await invoke<boolean>("rag_corpus_stale", {
            name: c.name,
          });
        } catch {
          // Best-effort: leave this corpus's staleness unknown (no badge).
        }
        if (cancelled) return;
      }
      for (const name of freshSince.current) next[name] = false;
      setStale(next);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [corpusNamesKey]);

  // A corpus was just indexed again. The check above only runs when the list
  // of names changes.
  const markFresh = useCallback((name: string) => {
    freshSince.current.add(name);
    setStale((s) => ({ ...s, [name]: false }));
  }, []);

  return { corpora, stale, refresh, markFresh };
}
