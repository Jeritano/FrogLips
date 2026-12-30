import { useMemo, useState } from "react";
import type { DiagEntry, DiagLevel } from "../../lib/diagnostics";

export type EntryFilter = ReturnType<typeof useEntryFilter>;

/** Which of the entries are listed (by level and source) and in what order. */
export function useEntryFilter(entries: DiagEntry[]) {
  const [level, setLevel] = useState<"all" | DiagLevel>("all");
  const [source, setSource] = useState<string>("");
  const [sortNewestFirst, setSortNewestFirst] = useState(true);

  const sourceOptions = useMemo(() => {
    const set = new Set<string>();
    for (const e of entries) set.add(e.source);
    // Keep the chosen filter listed, so the dropdown never reads "any" while
    // rows are still filtered.
    if (source) set.add(source);
    return Array.from(set).sort();
  }, [entries, source]);

  const filtered = useMemo(() => {
    const src = source.trim();
    const rows = entries.filter((e) => {
      if (level !== "all" && e.level !== level) return false;
      if (src && e.source !== src) return false;
      return true;
    });
    rows.sort((a, b) => (sortNewestFirst ? b.ts - a.ts : a.ts - b.ts));
    return rows;
  }, [entries, level, source, sortNewestFirst]);

  return {
    level,
    setLevel,
    source,
    setSource,
    sourceOptions,
    sortNewestFirst,
    setSortNewestFirst,
    filtered,
  };
}
