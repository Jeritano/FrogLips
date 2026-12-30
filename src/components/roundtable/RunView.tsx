import { Check, RotateCcw, Save } from "lucide-react";
import { shownText } from "../../lib/copy-text";
import { formatUsd } from "../../lib/roundtable/cost";
import { useRoundtableRun } from "../../lib/roundtable/run-context";
import { Button, Input } from "../ui";
import { FileNote } from "./FileNote";
import { useSaveState } from "./outcomes";
import { Topbar } from "./Topbar";
import { SeatChips, Transcript } from "./Transcript";

interface Props {
  topbarSlot: HTMLElement | null;
  /** The moderator's half-typed words; the page keeps them between runs. */
  injectText: string;
  onInjectText: (text: string) => void;
  fileMsg: string | null;
  onSaveToFile: () => void;
  /** Reset was clicked once and waits for the second click. */
  resetArmed: boolean;
  onReset: () => void;
}

/** The running table, and its result until the user starts over. */
export function RunView({
  topbarSlot,
  injectText,
  onInjectText,
  fileMsg,
  onSaveToFile,
  resetArmed,
  onReset,
}: Props) {
  const run = useRoundtableRun();
  const saved = useSaveState();

  const copyTranscript = () => {
    const md = run.turns
      .filter((t) => t.status === "done")
      .map((t) => `**${t.speaker}:** ${t.text}`)
      .join("\n\n");
    void navigator.clipboard.writeText(
      shownText(`# Roundtable — ${run.config?.topic ?? ""}\n\n${md}`),
    );
  };

  return (
    <>
      <Topbar slot={topbarSlot} className="rt-live-head">
        <div className="rt-live-title">
          Roundtable{" "}
          {run.statusLabel && (
            <span className="rt-status">· {run.statusLabel}</span>
          )}
        </div>
        <div className="rt-meter">
          <span>{run.totals.turns} turns</span>
          <span>
            {(run.totals.tokensIn + run.totals.tokensOut).toLocaleString()} tok
          </span>
          <span
            title={
              run.totals.usdPartial
                ? "Some models have no published price — lower bound"
                : undefined
            }
          >
            {formatUsd(run.totals.usd)}
            {run.totals.usdPartial ? "+" : ""}
          </span>
        </div>
        <div className="rt-live-actions">
          {run.running ? (
            <Button size="sm" variant="danger" onClick={run.stop}>
              Stop
            </Button>
          ) : (
            <>
              <Button size="sm" variant="ghost" onClick={run.clear}>
                New table
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={onReset}
                title="Clear the run and restore default seats, topic, and settings"
              >
                <RotateCcw size={16} />{" "}
                {resetArmed ? "Confirm reset?" : "Reset"}
              </Button>
            </>
          )}
        </div>
      </Topbar>

      {run.config && (
        <div className="rt-roster">
          <SeatChips seats={run.config.seats} />
        </div>
      )}

      <Transcript turns={run.turns} empty="Starting…" />

      {run.endReason && !run.running && (
        <div className="rt-end" role="status">
          Ended — {run.endReason.replace("_", " ")} · {run.totals.turns} turns ·{" "}
          {formatUsd(run.totals.usd)}
          {saved === "saved" && (
            <>
              {" "}
              · saved <Check size={14} />
            </>
          )}
          {saved === "failed" && (
            <span role="alert">
              {" "}
              · could not save this outcome, use Save to file
            </span>
          )}
          <Button size="sm" variant="ghost" onClick={copyTranscript}>
            Copy
          </Button>
          <Button size="sm" variant="secondary" onClick={onSaveToFile}>
            <Save size={16} /> Save to file…
          </Button>
        </div>
      )}
      <FileNote text={fileMsg} />

      {run.running && (
        <div className="rt-inject">
          <Input
            placeholder="Moderator: steer the conversation… (Enter to inject)"
            value={injectText}
            onChange={(e) => onInjectText(e.target.value)}
            onKeyDown={(e) => {
              // Not the Enter that accepts a character being composed (Chinese,
              // Japanese, Korean), and not Shift+Enter.
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                injectText.trim()
              ) {
                run.inject(injectText);
                onInjectText("");
              }
            }}
          />
        </div>
      )}
    </>
  );
}
