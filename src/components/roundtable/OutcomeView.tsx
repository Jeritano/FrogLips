import { RotateCw, Save } from "lucide-react";
import { formatUsd } from "../../lib/roundtable/cost";
import { Button } from "../ui";
import { FileNote } from "./FileNote";
import { Topbar } from "./Topbar";
import { SeatChips, Transcript } from "./Transcript";
import type { OpenOutcome } from "./useOutcomes";

interface Props {
  topbarSlot: HTMLElement | null;
  outcome: OpenOutcome;
  /** Name of the view the back button leads to. */
  backLabel: string;
  onBack: () => void;
  onRunAgain: () => void;
  fileMsg: string | null;
  onSaveToFile: () => void;
}

/** A stored outcome, to read. */
export function OutcomeView({
  topbarSlot,
  outcome: { meta, payload },
  backLabel,
  onBack,
  onRunAgain,
  fileMsg,
  onSaveToFile,
}: Props) {
  const { config, turns, totals } = payload.run;
  return (
    <>
      <Topbar slot={topbarSlot} className="rt-live-head">
        <button type="button" className="wf-btn" onClick={onBack}>
          ← {backLabel}
        </button>
        <h1
          className="topbar-view-title"
          style={{
            fontSize: 16,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {meta.name}
        </h1>
        <div className="rt-live-actions" style={{ marginLeft: "auto" }}>
          <Button size="sm" variant="ghost" onClick={onRunAgain}>
            <RotateCw size={16} /> Run again
          </Button>
          <Button size="sm" variant="secondary" onClick={onSaveToFile}>
            <Save size={16} /> Save to file…
          </Button>
        </div>
      </Topbar>
      <div className="rt-roster">
        <SeatChips seats={config?.seats ?? []} />
        <span className="rt-status">
          {totals.turns} turns · {formatUsd(totals.usd)}
          {totals.usdPartial ? "+" : ""}
        </span>
      </div>
      <Transcript turns={turns} empty="Empty transcript." />
      <FileNote text={fileMsg} />
    </>
  );
}
