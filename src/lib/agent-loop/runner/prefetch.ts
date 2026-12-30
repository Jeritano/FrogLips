import type { ToolCall } from "../../../types";
import { isOllamaCloudModel } from "../../model-locality";
import {
  executeTool,
  formatToolError,
  isReadOnlyTool,
  parseToolArgs,
  type ExecuteToolOptions,
} from "../dispatch";
import { runWithConcurrency } from "../runner-helpers";
import { abortableToolResult } from "./abort";
import type { AgentRun } from "./run";

/** Read-only calls of one turn that run at the same time. */
const PARALLEL_READ_CAP = 6;

export interface Prefetched {
  result: string;
  threw: boolean;
  durationMs: number;
}

/** Results read ahead, by the call they answer. */
export type ReadAhead = ReadonlyMap<ToolCall, Prefetched>;

/** What every tool call of a run is given, read ahead or not. */
export function callOptions(run: AgentRun): ExecuteToolOptions {
  const { opts, access } = run;
  return {
    dryRun: opts.dryRun ?? false,
    // The shell command in progress is kept under the run's own signal, so a
    // run and its helpers never cancel each other's.
    shellTrackKey: opts.signal,
    signal: opts.signal,
    conversationId: opts.conversationId,
    // Project scope for the memory tools (remember/recall).
    workspaceRoot: opts.workspaceRoot,
    // Tools that write audit rows of their own name the Flow run in them.
    workflowRunId: opts.workflowRunId ?? null,
    permissions: access.permissions,
    egress: access.egress,
    origin: opts.origin,
    // Run target, for the cloud-sharing checks in memory/RAG tools.
    backend: opts.backend ?? "ollama",
    model: opts.model,
  };
}

/**
 * Run a turn's calls at the same time when every one only reads and none needs
 * an answer from the person; otherwise nothing. The turn then takes the calls
 * one by one as always and finds these results ready, so their order, the
 * checks, the audit rows and Stop are the same either way.
 *
 * `load_claude_skill` never runs here: it narrows what the run may call. A
 * file read too often is only noticed when its turn comes, so up to
 * `PARALLEL_READ_CAP` such reads may be spent; they change nothing.
 */
export async function readAhead(run: AgentRun, calls: ToolCall[]): Promise<ReadAhead> {
  const { opts, access, reads } = run;
  const ready = new Map<ToolCall, Prefetched>();
  const onlyReads =
    !isOllamaCloudModel(opts.model) &&
    calls.length > 1 &&
    calls.every((tc) => {
      const name = tc.function?.name ?? "";
      return isReadOnlyTool(name) && name !== "load_claude_skill" && access.permits(name);
    });
  if (!onlyReads) return ready;
  const cleared = await access.egress.clearBatch(
    calls.map((tc) => {
      const name = tc.function?.name ?? "";
      const parsed = parseToolArgs(name, tc.function?.arguments);
      return { name, args: parsed.ok ? parsed.args : {} };
    }),
  );
  if (!cleared) return ready;

  const tasks = calls.map((tc) => async () => {
    if (opts.signal.aborted) return;
    const name = tc.function?.name ?? "";
    const parsed = parseToolArgs(name, tc.function?.arguments);
    // Unreadable arguments are refused, and a kept result is used, when the
    // call's turn comes.
    if (!parsed.ok) return;
    if (reads.get(reads.keyOf(name, parsed.args)) !== undefined) return;
    const started = performance.now();
    let result: string;
    let threw = false;
    try {
      result = await abortableToolResult(
        executeTool(name, parsed.args, callOptions(run)),
        opts.signal,
      );
    } catch (e) {
      result = formatToolError(e);
      threw = true;
    }
    ready.set(tc, { result, threw, durationMs: performance.now() - started });
  });
  await runWithConcurrency(tasks, PARALLEL_READ_CAP);
  return ready;
}
