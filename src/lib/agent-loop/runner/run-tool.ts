import type { AuditOutcome, ChatImage } from "../../../types";
import { executeTool, formatToolError, isReadOnlyTool } from "../dispatch";
import { modelSeesPictures, takePicture, takesPicture } from "../pictures";
import { skillLimitsFromResult } from "../skill-limits";
import {
  awaitSubagents,
  listSubagents,
  runSubagent,
  spawnSubagentAsync,
} from "../subagent";
import { REGISTRY_BY_NAME } from "../tool-registry";
import type { AgentMetrics, ToolResult } from "../types";
import { abortableToolResult } from "./abort";
import { helperOptions } from "./helpers";
import { callOptions, type ReadAhead } from "./prefetch";
import type { AgentRun } from "./run";
import type { ClearedCall } from "./tool-gates";

/** Longest wait for helpers, and the one used when the model names none. */
const AWAIT_TIMEOUT_SECONDS = 600;

/** What a tool returned, before anything is made of it. */
export interface ToolRun {
  result: string;
  /** The tool threw instead of returning a result. */
  threw: boolean;
  durationMs: number;
}

/** Run a cleared call. A tool that throws gives an error result. The tool
 *  starts before this first waits, so a check right before the call holds. */
export async function runTool(
  run: AgentRun,
  call: ClearedCall,
  ahead: ReadAhead,
): Promise<ToolRun> {
  const started = performance.now();
  try {
    const { result, threw = false, durationMs } = await resultOf(run, call, ahead);
    return { result, threw, durationMs: durationMs ?? performance.now() - started };
  } catch (e) {
    return {
      result: formatToolError(e),
      threw: true,
      durationMs: performance.now() - started,
    };
  }
}

/** The result of a call: from the helpers, from what is at hand, or from the
 *  tool itself. */
async function resultOf(
  run: AgentRun,
  call: ClearedCall,
  ahead: ReadAhead,
): Promise<{ result: string; threw?: boolean; durationMs?: number }> {
  const { opts, access, reads, helpers } = run;
  const { name, args } = call;

  if (name === "spawn_subagent") {
    const result =
      args.mode === "async"
        ? await spawnSubagentAsync(args, helperOptions(run))
        : await runSubagent(args, helperOptions(run));
    access.egress.noteResult(name);
    return { result };
  }
  if (name === "await_subagents") {
    const ids = Array.isArray(args.subagent_ids)
      ? (args.subagent_ids as unknown[]).map((v) => String(v))
      : [];
    // Models send the time as text too. No time at all would give up on the
    // helpers at once, and a huge one would hold the run.
    const asked = Number(args.timeout_seconds ?? AWAIT_TIMEOUT_SECONDS);
    const seconds =
      Number.isFinite(asked) && asked > 0 ? asked : AWAIT_TIMEOUT_SECONDS;
    const result = await awaitSubagents(
      ids,
      Math.min(AWAIT_TIMEOUT_SECONDS, seconds) * 1000,
      helpers.signal,
    );
    access.egress.noteResult(name);
    return { result };
  }
  if (name === "list_subagents") return { result: listSubagents(helpers.signal) };

  const kept = reads.get(call.readKey);
  if (kept !== undefined) return { result: kept };

  const ready = ahead.get(call.tc);
  if (ready) {
    if (!ready.threw) reads.keep(call.readKey, ready.result);
    return ready;
  }

  const running = executeTool(name, args, {
    ...callOptions(run),
    personApproved: call.personApproved,
    fullAccess: call.free,
    runHasFullAccess: call.fullAccess,
    readOnly: call.readsOnly,
    computerUse: call.computerUse,
    undo: call.undo,
    kill: call.kill,
    page: call.page,
  });
  if (!opts.dryRun) run.tasks.watch(name, call.personApproved, running);
  const result = await abortableToolResult(running, opts.signal);
  // A skill that declares its tools limits the run from here on, whether it
  // was loaded directly or by a replayed workflow skill.
  for (const declared of skillLimitsFromResult(name, result)) {
    access.narrowTo(declared);
  }
  reads.keep(call.readKey, result);
  return { result };
}

/** Add a call to the totals and the per-tool figures. A failure here is a
 *  tool that threw; one that returned an error is told apart in the audit. */
function countCall(metrics: AgentMetrics, name: string, ran: ToolRun): void {
  metrics.totalToolMs += ran.durationMs;
  metrics.toolCalls++;
  if (!metrics.toolStats) metrics.toolStats = {};
  const slot = metrics.toolStats[name] ?? { count: 0, totalMs: 0, errors: 0 };
  slot.count += 1;
  slot.totalMs += Math.max(0, ran.durationMs);
  if (ran.threw) slot.errors += 1;
  metrics.toolStats[name] = slot;
}

/** How a call went, read from its result: many tools return
 *  `{ok:false, kind}` instead of throwing. A suppressed call of a dry run is
 *  recorded as such, whether or not it says ok. */
function outcomeOf(ran: ToolRun): { outcome: AuditOutcome; errorKind: string | null } {
  if (ran.threw) return { outcome: "error", errorKind: "tool_error" };
  let body: Partial<ToolResult> | null;
  try {
    body = JSON.parse(ran.result) as Partial<ToolResult> | null;
  } catch {
    return { outcome: "ok", errorKind: null };
  }
  const failed = body?.ok === false;
  const kind = failed && typeof body?.kind === "string" ? body.kind : null;
  if (body?.dry_run === true) {
    const blocked = failed && typeof body.blocked_by_safety === "string";
    return { outcome: "dry_run", errorKind: blocked ? "blocked_by_safety" : kind };
  }
  return failed ? { outcome: "error", errorKind: kind } : { outcome: "ok", errorKind: null };
}

/**
 * Take in the result of a call that ran: figures, the message and audit row,
 * and what it means for the rest of the run. Returns the screenshot it took,
 * if any, and whether it succeeded.
 */
export async function takeResult(
  run: AgentRun,
  call: ClearedCall,
  ran: ToolRun,
): Promise<{ picture?: ChatImage; succeeded: boolean }> {
  const { opts, metrics } = run;
  const { name } = call;
  countCall(metrics, name, ran);
  opts.onMetrics?.({ ...metrics });

  const { outcome, errorKind } = outcomeOf(ran);
  let { result } = ran;
  // A screenshot travels as an attached image, added after the turn's calls,
  // not in the result text (pictures.ts).
  let picture: ChatImage | undefined;
  if (takesPicture(name) && outcome === "ok") {
    const taken = takePicture(
      name,
      result,
      await modelSeesPictures(opts.model, opts.backend, opts.serverStatus),
    );
    result = taken.result;
    picture = taken.picture ?? undefined;
  }

  run.transcript.addToolResult(call.tc, result, {
    approval: call.approval,
    outcome,
    errorKind,
    args: call.args,
    durationMs: ran.durationMs,
  });
  run.transcript.publish();

  run.progress.noteCall(name, outcome);
  run.tests.noteCall({ id: call.tc.id, name, args: call.args }, outcome, result);
  const succeeded = outcome !== "error";
  if (succeeded && REGISTRY_BY_NAME.get(name)?.sideEffect !== "read") {
    metrics.mayHaveWritten = true;
  }
  // Even a failed call may have changed something first: a write of several
  // files can stop halfway.
  if (!isReadOnlyTool(name)) {
    run.reads.forget();
    run.progress.forgetTurns();
  }
  return { picture, succeeded };
}
