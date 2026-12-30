import { useCallback, useEffect, useRef, useState } from "react";
import { usePersistedState } from "../../hooks/usePersistedState";
import { MIN_SEATS } from "./seats";
import {
  isSavedTableArray,
  type SavedTable,
  type TableSettings,
} from "./table-settings";
import type { TableDraft } from "./useTableSettings";

const STORAGE_KEY = "roundtable.saved";

/**
 * The user's tables and which one is open in the editor. What is edited there
 * is saved back into the open table by itself.
 */
export function useSavedTables({
  settings,
  load,
}: Pick<TableDraft, "settings" | "load">) {
  const [savedTables, setSavedTables] = usePersistedState<SavedTable[]>(
    STORAGE_KEY,
    [],
    isSavedTableArray,
  );
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [name, setName] = useState("");
  // false = the list of tables; true = the editor.
  const [editing, setEditing] = useState(false);

  // Once: settings kept by an app version that had no saved tables become the
  // first one.
  const imported = useRef(false);
  useEffect(() => {
    if (imported.current) return;
    imported.current = true;
    // A stored list, even an empty one, means the import is behind us and
    // deleted tables stay deleted.
    if (localStorage.getItem(STORAGE_KEY) !== null) return;
    if (savedTables.length === 0 && settings.seats.length >= MIN_SEATS) {
      setSavedTables([
        { id: `rt${Date.now()}`, name: "My roundtable", ...settings },
      ]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-save waits for a 400 ms pause: names, personas and the topic change on
  // every key press, and each save writes the whole list.
  const savedTablesRef = useRef(savedTables);
  savedTablesRef.current = savedTables;
  // The newest save still waiting. `direct` writes localStorage itself, for
  // when the page is leaving and the state's own write no longer happens.
  const pendingSave = useRef<((direct: boolean) => void) | null>(null);
  useEffect(() => {
    if (!editing || !loadedId) return;
    const apply = (cur: SavedTable[]) =>
      cur.map((t) =>
        t.id === loadedId
          ? { ...t, name: name.trim() || t.name, ...settings }
          : t,
      );
    const save = (direct: boolean) => {
      pendingSave.current = null;
      if (!direct) {
        setSavedTables(apply);
        return;
      }
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify(apply(savedTablesRef.current)),
        );
      } catch {
        /* storage full or unavailable: best effort, as in usePersistedState */
      }
    };
    pendingSave.current = save;
    const timer = setTimeout(() => save(false), 400);
    // Only cancels: a newer key press is about to queue a fresher save.
    return () => clearTimeout(timer);
  }, [editing, loadedId, name, settings, setSavedTables]);
  // Leaving the page before the pause is over must not lose the last edit.
  useEffect(() => () => pendingSave.current?.(true), []);

  const open = useCallback(
    (id: string) => {
      const t = savedTables.find((x) => x.id === id);
      if (!t) return;
      load({ ...t, seats: t.seats.map((s) => ({ ...s })) });
      setLoadedId(t.id);
      setName(t.name);
      setEditing(true);
    },
    [savedTables, load],
  );

  /** Adds a table and opens it. */
  const create = useCallback(
    (tableName: string, s: TableSettings) => {
      const id = `rt${Date.now()}`;
      setSavedTables((cur) => [...cur, { id, name: tableName, ...s }]);
      load(s);
      setLoadedId(id);
      setName(tableName);
      setEditing(true);
    },
    [setSavedTables, load],
  );

  const remove = useCallback(
    (id: string) => {
      setSavedTables((cur) => cur.filter((t) => t.id !== id));
      if (loadedId === id) {
        setLoadedId(null);
        setName("");
      }
    },
    [loadedId, setSavedTables],
  );

  return {
    savedTables,
    loadedId,
    name,
    setName,
    editing,
    setEditing,
    open,
    create,
    remove,
  };
}
