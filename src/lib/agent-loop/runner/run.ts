import type { Message, ProjectPolicy } from "../../../types";
import type { ToolFitness } from "../../model-capabilities";
import type { RunTasks } from "../run-tasks";
import type { AgentMetrics, AgentRunOptions } from "../types";
import type { WireMessages } from "../wire-messages";
import type { RunAccess } from "./access";
import type { RunApprovals } from "./run-approvals";
import type { Checkpoints } from "./checkpoints";
import type { HelperScope } from "./helpers";
import type { Progress } from "./progress";
import type { ReadMemory } from "./read-memory";
import type { ReplyState } from "./read-reply";
import type { TestCheck } from "./test-check";
import type { Transcript } from "./transcript";

/**
 * One run of the agent loop, from its start to its end. Built by `prepareRun`,
 * closed by `endRun`. Every part that changes while the run goes on is owned
 * by the file that defines it; the others read it or call its methods.
 */
export interface AgentRun {
  readonly opts: AgentRunOptions;
  readonly metrics: AgentMetrics;
  /** The conversation: what is shown, and what the next request is made of. */
  readonly transcript: Transcript;
  /** The person's latest message, kept whole when the context is cut. */
  readonly request: Message | undefined;
  /** Turns the conversation into what is sent. */
  readonly wire: WireMessages;
  readonly checkpoints: Checkpoints;
  /** What the run may call and where it may send data. */
  readonly access: RunAccess;
  readonly projectPolicy: ProjectPolicy | null;
  /** What the person allowed or refused during the run. */
  readonly approvals: RunApprovals;
  readonly reads: ReadMemory;
  /** Whether the run gets anywhere. */
  readonly progress: Progress;
  /** Replies that led to no tool call, and what was done about them. */
  readonly replies: ReplyState;
  /** Whether the project's tests still pass after its changes. */
  readonly tests: TestCheck;
  /** The helpers it started. */
  readonly helpers: HelperScope;
  /** What it leaves running, stopped at its end if nobody approved it. */
  readonly tasks: RunTasks;
  readonly fitness: ToolFitness;
  /** A person sees the reply in a chat. */
  readonly isChat: boolean;
  /** The run could write a file when it began. */
  readonly canWriteFile: boolean;
  readonly maxTurns: number;
}

/** After a turn: another one, or the end of the run with this answer (null
 *  when the person stopped it). */
export type TurnEnd = "next turn" | { answer: string | null };

/** End the run with a message that says why. The text is returned, not null,
 *  so the caller saves it as the run's answer. */
export function endWithNotice(
  { opts, transcript }: Pick<AgentRun, "opts" | "transcript">,
  notice: string,
): { answer: string } {
  transcript.add("assistant", notice);
  transcript.publish();
  opts.onStatusChange("done");
  return { answer: notice };
}
