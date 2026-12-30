import { logDiag } from "../diagnostics";
import { withRunLease } from "../run-lease";
import { askModel } from "./runner/ask-model";
import { endRun } from "./runner/finish";
import { prepareRun } from "./runner/prepare";
import { readReply } from "./runner/read-reply";
import { endWithNotice, type AgentRun } from "./runner/run";
import { takeSteering } from "./runner/steering";
import { runToolTurn } from "./runner/tool-turn";
import type { AgentRunOptions } from "./types";

export { checkpointTurnsFrom, rehydrateCheckpointTurns } from "./runner/checkpoints";
export { stripUnpairedToolCalls } from "./runner/transcript";
// Re-exported for importers that resolve them from `./runner`.
export {
  matchesPolicyPattern,
  normalizePolicyPath,
  policyDecisionFor,
} from "./approvals";

/**
 * Fit a run to the workspace its lease names. The native side confines file
 * access to that folder, so the prompt and the project policy must describe the
 * same one. A chat follows a folder the user just changed; a subagent or a run
 * whose caller pinned its folder was prepared for that folder, so it stops
 * instead. Exported for tests.
 */
export function inLeasedWorkspace(
  opts: AgentRunOptions,
  root: string | null,
): AgentRunOptions {
  if ((opts.workspaceRoot ?? null) === root) return opts;
  if ((opts._subagentDepth ?? 0) > 0) {
    throw new Error(
      "The workspace folder changed before this subagent could start, so it was stopped.",
    );
  }
  if (opts.workspacePinned) {
    throw new Error(
      "The workspace folder changed while this run was in progress, so it was stopped.",
    );
  }
  return { ...opts, workspaceRoot: root, projectPolicy: undefined };
}

/** Run one agent turn. The workspace cannot change until it returns. */
export async function runAgentLoop(
  opts: AgentRunOptions,
): Promise<string | null> {
  let leased = false;
  try {
    return await withRunLease((lease) => {
      leased = true;
      return runLeasedAgentLoop(inLeasedWorkspace(opts, lease.workspace_root));
    });
  } catch (e) {
    if (leased) throw e;
    // The bridge itself failed. The run is still confined natively; only the
    // "folder cannot change meanwhile" guarantee is missing.
    logDiag({
      level: "warn",
      source: "agent-loop",
      message: "could not register this run; the workspace is not held for it",
      detail: e,
    });
    return runLeasedAgentLoop(opts);
  }
}

async function runLeasedAgentLoop(
  given: AgentRunOptions,
): Promise<string | null> {
  const run = await prepareRun(given);
  if ("notStarted" in run) return run.notStarted;
  try {
    return await takeTurns(run);
  } finally {
    await endRun(run);
  }
}

/** Ask the model, run the tools it calls, and again, until it answers, the run
 *  is stopped (null), or its turns are used up. */
async function takeTurns(run: AgentRun): Promise<string | null> {
  const { opts, metrics, transcript, maxTurns } = run;
  for (let turn = 1; turn <= maxTurns; turn++) {
    if (opts.signal.aborted) return null;
    metrics.iterations = turn;
    if (takeSteering(run)) transcript.publish();

    const reply = await askModel(run);
    if (!reply) return null;
    let next = await readReply(run, reply, turn);
    if (next !== "next turn" && "calls" in next) {
      next = await runToolTurn(run, reply, next.calls, turn);
    }
    if (next !== "next turn") return next.answer;
  }
  return endWithNotice(
    run,
    `[Agent reached its turn limit (${maxTurns}) without finishing. ` +
      `Its work so far is saved — reply "continue" to resume, or raise the ` +
      `turn limit in Agent settings for long multi-file builds.]`,
  ).answer;
}
