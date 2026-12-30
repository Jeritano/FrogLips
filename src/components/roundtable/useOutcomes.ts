import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/tauri-api";
import { logDiag } from "../../lib/diagnostics";
import type { FinishedRoundtable } from "../../lib/roundtable/run-context";
import type { RoundtableRunSummary } from "../../types";
import { storeOutcome, type OutcomePayload } from "./outcomes";
import { storeSampleOutcome } from "./sample-outcome";
import type { TableSettings } from "./table-settings";

/** A stored outcome open for reading. */
export interface OpenOutcome {
  meta: RoundtableRunSummary;
  payload: OutcomePayload;
}

const logFailure = (message: string) => (e: unknown) =>
  logDiag({ level: "warn", source: "roundtable", message, detail: e });

/**
 * Stored outcomes: those of the open table, all of them for the list of tables,
 * and the one being read. `onNote` shows a message on the page (null clears it).
 */
export function useOutcomes(
  loadedId: string | null,
  editing: boolean,
  onNote: (text: string | null) => void,
) {
  const [outcomes, setOutcomes] = useState<RoundtableRunSummary[]>([]);
  const [allOutcomes, setAllOutcomes] = useState<RoundtableRunSummary[]>([]);
  const [listOpen, setListOpen] = useState(false);
  const [viewing, setViewing] = useState<OpenOutcome | null>(null);
  const loadedIdRef = useRef(loadedId);
  loadedIdRef.current = loadedId;

  const refreshAll = useCallback(() => {
    api
      .roundtableRunList(null)
      .then(setAllOutcomes)
      .catch(logFailure("list outcomes failed"));
  }, []);
  const refresh = useCallback((tableId: string) => {
    api
      .roundtableRunList(tableId)
      .then((rows) => {
        // Another table may be open by now.
        if (loadedIdRef.current === tableId) setOutcomes(rows);
      })
      .catch(logFailure("list outcomes failed"));
  }, []);

  const sampleTried = useRef(false);
  useEffect(() => {
    // Claimed before the wait: this effect can run again while it goes on.
    if (sampleTried.current) return;
    sampleTried.current = true;
    void storeSampleOutcome().then((stored) => {
      if (stored) refreshAll();
    });
  }, [refreshAll]);

  useEffect(() => {
    setOutcomes((cur) => cur.filter((o) => o.table_id === loadedId));
  }, [loadedId]);
  useEffect(() => {
    if (!editing) refreshAll();
  }, [editing, refreshAll]);
  useEffect(() => {
    if (editing && loadedId) refresh(loadedId);
  }, [editing, loadedId, refresh]);

  /** Called when a run ends, also while another page is on screen. */
  const store = useCallback(
    (tableId: string | null, editor: TableSettings, done: FinishedRoundtable) =>
      storeOutcome(tableId, editor, done, () => {
        if (tableId && loadedIdRef.current === tableId) refresh(tableId);
      }),
    [refresh],
  );

  const open = useCallback(
    (id: number) => {
      onNote(null);
      api
        .roundtableRunGet(id)
        .then((row) => {
          let payload: OutcomePayload;
          try {
            payload = JSON.parse(row.transcript_json) as OutcomePayload;
          } catch {
            onNote("Could not read that outcome (corrupt data).");
            return;
          }
          setViewing({ meta: row, payload });
          setListOpen(false);
        })
        .catch(logFailure("open outcome failed"));
    },
    [onNote],
  );

  /** Closes the outcome being read, back to the table's list or not. */
  const close = useCallback((toList: boolean) => {
    setViewing(null);
    setListOpen(toList);
  }, []);

  const remove = useCallback(
    (id: number) => {
      api
        .roundtableRunDelete(id)
        .then(() => {
          if (loadedId) refresh(loadedId);
          refreshAll();
        })
        .catch(logFailure("delete outcome failed"));
    },
    [loadedId, refresh, refreshAll],
  );

  return {
    outcomes,
    allOutcomes,
    listOpen,
    setListOpen,
    viewing,
    store,
    open,
    close,
    remove,
  };
}
