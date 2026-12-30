import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/tauri-api";
import type { HfModel } from "../hf-library/loader";

/** The models of the HuggingFace catalog that match what was searched for. */
export function useCatalogSearch() {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<HfModel[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchErr, setSearchErr] = useState<string | null>(null);

  // Browse the HF GGUF catalog (rich fields via full=true). Empty query →
  // most-downloaded; query → filtered.
  const searchSeq = useRef(0);
  const loadBrowse = useCallback(async (q: string) => {
    const seq = ++searchSeq.current;
    setSearching(true);
    setSearchErr(null);
    try {
      const res = await api.hfListModels({
        limit: 60,
        sort: "downloads",
        filter: ["gguf"],
        full: true,
        search: q.trim(),
      });
      if (seq !== searchSeq.current) return; // a newer search replaced it
      setHits(Array.isArray(res.models) ? (res.models as HfModel[]) : []);
    } catch (err) {
      if (seq !== searchSeq.current) return;
      setSearchErr(
        err instanceof Error ? err.message : "couldn't reach HuggingFace",
      );
      setHits([]);
    } finally {
      if (seq === searchSeq.current) setSearching(false);
    }
  }, []);

  const search = useCallback(() => void loadBrowse(query), [loadBrowse, query]);
  useEffect(() => {
    void loadBrowse("");
  }, [loadBrowse]);

  return { query, setQuery, hits, searching, searchErr, search };
}
