import { useSyncExternalStore } from "react";
import { api } from "../../lib/tauri-api";
import { logDiag } from "../../lib/diagnostics";
import { formatUsd } from "../../lib/roundtable/cost";
import type { FinishedRoundtable } from "../../lib/roundtable/run-context";
import type {
  RoundtableConfig,
  RoundtableEndReason,
  RoundtableTotals,
  Turn,
} from "../../lib/roundtable/types";
import type { TableSettings } from "./table-settings";

/**
 * What is stored per outcome: the settings to run it again and the result to
 * show or export. `v` tells a future change of shape apart.
 */
export interface OutcomePayload {
  v: 1;
  editor: TableSettings;
  run: {
    config: RoundtableConfig | null;
    turns: Turn[];
    totals: RoundtableTotals;
    endReason: RoundtableEndReason | null;
    completedAt: number;
  };
}

/* Whether the latest finished run's outcome was stored. Kept outside the view
 * because the save also happens while another page is on screen. */
type SaveState = "saved" | "failed" | null;
let saveState: SaveState = null;
const saveListeners = new Set<() => void>();
function setSaveState(next: SaveState) {
  saveState = next;
  saveListeners.forEach((l) => l());
}
function subscribeSaveState(listener: () => void) {
  saveListeners.add(listener);
  return () => void saveListeners.delete(listener);
}
export function useSaveState(): SaveState {
  return useSyncExternalStore(subscribeSaveState, () => saveState);
}
export const clearSaveState = () => setSaveState(null);

/** Stores a finished run under the table and settings it was started with. */
export function storeOutcome(
  tableId: string | null,
  editor: TableSettings,
  done: FinishedRoundtable,
  onSaved: () => void,
) {
  const topic = done.config.topic;
  const when = new Date(done.completedAt).toLocaleString();
  const name = `${(topic || "Roundtable").slice(0, 60)} · ${when}`;
  const { config, turns, totals, endReason, completedAt } = done;
  const payload: OutcomePayload = {
    v: 1,
    editor,
    run: { config, turns, totals, endReason, completedAt },
  };
  setSaveState(null);
  api
    .roundtableRunSave(
      tableId,
      name,
      topic,
      turns.length,
      JSON.stringify(payload),
    )
    .then(() => {
      setSaveState("saved");
      onSaved();
    })
    .catch((e) => {
      // No retry: the row may have been committed before the failure was
      // reported, and a second save would duplicate it. The run stays in
      // memory and can still be saved to a file.
      setSaveState("failed");
      logDiag({
        level: "error",
        source: "roundtable",
        message: "save outcome failed",
        detail: e,
      });
    });
}

/** A finished run as a Markdown document. */
export function outcomeToMarkdown(
  topic: string,
  turns: Turn[],
  totals: RoundtableTotals,
): string {
  const head =
    `# Roundtable — ${topic}\n\n` +
    `_${turns.filter((t) => t.status === "done").length} turns · ` +
    `${(totals.tokensIn + totals.tokensOut).toLocaleString()} tokens · ` +
    `${formatUsd(totals.usd)}${totals.usdPartial ? "+" : ""}_\n\n---\n\n`;
  const body = turns
    .filter((t) => t.status === "done")
    .map((t) => `**${t.speaker}:**\n\n${t.text}`)
    .join("\n\n---\n\n");
  return head + body + "\n";
}
