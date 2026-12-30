import type { AuditOutcome } from "../../../types";
import { isDuplicateTurn } from "../runner-helpers";
import { endWithNotice, type AgentRun, type TurnEnd } from "./run";

/** Turns a new one is compared with. More than one, so going back and forth
 *  between two calls is noticed too. */
const DEDUPE_HISTORY = 3;
/** Failed calls in a row, whatever their arguments, before the model is told
 *  to stop and report. */
const MAX_CONSECUTIVE_TOOL_ERRORS = 5;
/** Turns in a row with calls but no success. Counts calls that were refused
 *  too, which the limit above does not. */
const MAX_NONPROGRESS_TURNS = 4;
/** The model may ignore the first hint and go on to the turn limit, paid for
 *  turn by turn on a cloud route. This many hints end the run. */
const MAX_STOP_AND_REPORT_HINTS = 2;

/** Research calls without a written file before the model is told to write it.
 *  Generous: real research may need eight searches or more. */
const RESEARCH_NUDGE_THRESHOLD = 10;
/** Outside research only: reading the project before changing it is work. */
const RESEARCH_TOOLS: ReadonlySet<string> = new Set(["web_search", "web_fetch", "read_pdf"]);
const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "write_files",
  "edit_file",
  "multi_edit",
  "apply_patch",
]);

/** What a turn that got nowhere leads to: nothing yet, a hint to stop and
 *  report, or the end of the run. */
export type Verdict = "go on" | "report" | "halt";

/** Counts what a run gets done, to end one that is stuck. */
export class Progress {
  /** The calls of the last turns, by signature. */
  private recentTurns: string[][] = [];
  private failuresInARow = 0;
  private turnsWithoutSuccess = 0;
  private hintsGiven = 0;
  /** A hint was given and nothing has succeeded since. */
  private warned = false;
  private stuckOn = "repeated tool failures";
  private hintDue = false;
  private researchCalls = 0;
  private filesWritten = 0;
  private toldToWrite = false;

  /** Whether these calls were all made in one of the last turns already. */
  isRepeat(signatures: string[]): boolean {
    return isDuplicateTurn(signatures, this.recentTurns);
  }

  rememberTurn(signatures: string[]): void {
    this.recentTurns.push(signatures);
    if (this.recentTurns.length > DEDUPE_HISTORY) this.recentTurns.shift();
  }

  /** Something may have changed, so the same calls may be made again: a model
   *  reads a file it just wrote to check it. */
  forgetTurns(): void {
    this.recentTurns = [];
  }

  /** Count a call that ran. A dry run counts as a success. */
  noteCall(tool: string, outcome: AuditOutcome): void {
    if (outcome === "error") {
      this.failuresInARow++;
      if (this.failuresInARow >= MAX_CONSECUTIVE_TOOL_ERRORS) {
        this.hintDue = true;
        this.stuckOn = `${MAX_CONSECUTIVE_TOOL_ERRORS} consecutive tool failures`;
      }
      return;
    }
    this.failuresInARow = 0;
    if (RESEARCH_TOOLS.has(tool)) this.researchCalls++;
    if (FILE_WRITE_TOOLS.has(tool)) this.filesWritten++;
  }

  /** Count a turn that only repeated earlier calls. After a hint, one such
   *  turn ends the run. */
  afterRepeat(): Verdict {
    const stuckOn = "repeating the same rejected tool call";
    if (this.warned) {
      this.stuckOn = stuckOn;
      this.hintsGiven++;
      return "halt";
    }
    this.turnsWithoutSuccess++;
    if (this.turnsWithoutSuccess < MAX_NONPROGRESS_TURNS) return "go on";
    this.stuckOn = stuckOn;
    return this.nextHint();
  }

  /** Count a turn whose calls were run or refused. */
  afterCalls(succeeded: boolean): Verdict {
    if (succeeded) {
      this.turnsWithoutSuccess = 0;
      this.warned = false;
      this.hintsGiven = 0;
    } else {
      this.turnsWithoutSuccess++;
      if (this.turnsWithoutSuccess >= MAX_NONPROGRESS_TURNS) {
        this.hintDue = true;
        this.stuckOn = `${this.turnsWithoutSuccess} turns with no successful tool execution`;
      }
    }
    if (!this.hintDue) return "go on";
    this.hintDue = false;
    this.failuresInARow = 0;
    return this.nextHint();
  }

  private nextHint(): Verdict {
    this.hintsGiven++;
    if (this.hintsGiven >= MAX_STOP_AND_REPORT_HINTS) return "halt";
    this.warned = true;
    return "report";
  }

  get reportHint(): string {
    return (
      `[agent-loop] Stuck: ${this.stuckOn}. ` +
      "Stop retrying tools. Report to the user what you were trying to do, " +
      "what failed, and the error messages — then ask how to proceed. " +
      "If you keep making no progress the run will be halted."
    );
  }

  get haltNotice(): string {
    return (
      `[Stopped: no progress after ${this.hintsGiven} attempts ` +
      `(was stuck on ${this.stuckOn}). The run was halted to avoid spending ` +
      `more on a loop that wasn't advancing. Its work so far is saved — ` +
      `review the errors above, then reply "continue" to resume or adjust ` +
      `the request.]`
    );
  }

  /** How many research calls were made with no file written, when that is too
   *  many and the model was not told yet; else 0. */
  get overdueResearch(): number {
    const overdue =
      !this.toldToWrite &&
      this.filesWritten === 0 &&
      this.researchCalls >= RESEARCH_NUDGE_THRESHOLD;
    return overdue ? this.researchCalls : 0;
  }

  noteToldToWrite(): void {
    this.toldToWrite = true;
  }
}

/** Give the hint or end the run, as `verdict` says. */
export function carryOut(run: AgentRun, verdict: Verdict): TurnEnd {
  if (verdict === "halt") return endWithNotice(run, run.progress.haltNotice);
  if (verdict === "report") {
    run.transcript.add("system", run.progress.reportHint);
    run.transcript.publish();
  }
  return "next turn";
}
