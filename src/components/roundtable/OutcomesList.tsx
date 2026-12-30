import { FileText } from "lucide-react";
import { EmptyState } from "../EmptyState";
import type { TwoClickConfirm } from "../../lib/use-two-click-confirm";
import type { RoundtableRunSummary } from "../../types";
import { FileNote } from "./FileNote";
import { SavedRows, type SavedRow } from "./SavedRows";
import { Topbar } from "./Topbar";

/** Rows for stored outcomes, here and in the list of tables. */
export const outcomeRows = (
  outcomes: RoundtableRunSummary[],
  onOpen: (id: number) => void,
  onDelete: (id: number) => void,
): SavedRow[] =>
  outcomes.map((o) => ({
    key: `o:${o.id}`,
    name: o.name,
    spokenName: `outcome ${o.name}`,
    meta: `${o.turns} turns`,
    onOpen: () => onOpen(o.id),
    onDelete: () => onDelete(o.id),
  }));

interface Props {
  topbarSlot: HTMLElement | null;
  tableName: string;
  onBack: () => void;
  outcomes: RoundtableRunSummary[];
  onOpen: (id: number) => void;
  onDelete: (id: number) => void;
  confirmer: TwoClickConfirm;
  fileMsg: string | null;
}

/** The stored outcomes of the open table. */
export function OutcomesList({
  topbarSlot,
  tableName,
  onBack,
  outcomes,
  onOpen,
  onDelete,
  confirmer,
  fileMsg,
}: Props) {
  return (
    <>
      <Topbar slot={topbarSlot} className="rt-setup-head" bare>
        <button type="button" className="wf-btn" onClick={onBack}>
          ← {tableName || "Table"}
        </button>
        <h1 className="topbar-view-title">Outcomes</h1>
      </Topbar>
      <FileNote text={fileMsg} />
      {outcomes.length === 0 ? (
        <EmptyState
          icon={<FileText size={24} />}
          heading="No saved outcomes yet"
          sub="Run this roundtable and its result is saved here automatically."
        />
      ) : (
        <SavedRows
          rows={outcomeRows(outcomes, onOpen, onDelete)}
          confirmer={confirmer}
        />
      )}
    </>
  );
}
