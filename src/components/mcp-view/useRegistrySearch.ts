import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/tauri-api";
import { errorText } from "../../lib/mcp-servers";
import type { McpRegistryEntry } from "../../types";

export type RegistrySearch = ReturnType<typeof useRegistrySearch>;

/**
 * Search in the MCP registry. It asks only while `active`, 250 ms after the
 * last key, and keeps the search and its results in between. Problems go to
 * `setErr`, which must keep one identity.
 */
export function useRegistrySearch(
  active: boolean,
  setErr: (message: string | null) => void,
) {
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<McpRegistryEntry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Only the newest question may answer: a slow reply to an earlier search must
  // not replace the results of the current one.
  const turnRef = useRef(0);
  const load = useCallback(
    (q: string, cursor: string | null) => {
      const turn = ++turnRef.current;
      setLoading(true);
      api
        .mcpRegistrySearch(q, cursor)
        .then((page) => {
          if (turn !== turnRef.current) return;
          setEntries((had) =>
            cursor ? [...had, ...page.servers] : page.servers,
          );
          setNext(page.next);
          setErr(null);
        })
        .catch((e) => {
          if (turn !== turnRef.current) return;
          if (!cursor) setEntries([]);
          setErr(errorText(e));
        })
        .finally(() => {
          if (turn === turnRef.current) setLoading(false);
        });
    },
    [setErr],
  );

  useEffect(() => {
    if (!active) return;
    setLoading(true);
    const t = setTimeout(() => load(query.trim(), null), 250);
    return () => clearTimeout(t);
  }, [active, query, load]);

  return {
    query,
    setQuery,
    entries,
    loading,
    /** There are more servers than the ones in `entries`. */
    hasMore: !!next,
    showMore: () => load(query.trim(), next),
  };
}
