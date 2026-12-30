import { logDiag } from "../../diagnostics";
import { api } from "../../tauri-api";
import { rememberConversationContent } from "../egress";
import type { AgentMetrics } from "../types";
import type { AgentRun } from "./run";

/** Save the run's figures. A failure is only logged; it never affects the run. */
function recordSessionMetricsSafe(
  conversationId: number,
  metrics: AgentMetrics,
): void {
  try {
    void api
      .agentSessionMetricsRecord({
        ts: Date.now(),
        conversation_id: String(conversationId),
        iterations: metrics.iterations,
        tool_calls: metrics.toolCalls,
        total_tool_ms: Math.max(0, Math.round(metrics.totalToolMs)),
        total_llm_ms: Math.max(0, Math.round(metrics.totalLlmMs)),
        prompt_tokens: metrics.promptTokens,
        completion_tokens: metrics.completionTokens,
      })
      .catch((e) => {
        logDiag({
          level: "warn",
          source: "session-metrics",
          message: "record failed",
          detail: e,
        });
      });
  } catch (e) {
    logDiag({
      level: "warn",
      source: "session-metrics",
      message: "record sync error",
      detail: e,
    });
  }
}

/** Clean up after a run, however it ended: answered, stopped, failed or out of
 *  turns. */
export async function endRun(run: AgentRun): Promise<void> {
  const { opts, access, transcript } = run;
  run.helpers.end();
  // The turns since the last save.
  try {
    run.checkpoints.flush(true);
  } catch (e) {
    logDiag({
      level: "warn",
      source: "agent-loop",
      message: "final checkpoint flush failed",
      detail: e,
    });
  }
  recordSessionMetricsSafe(opts.conversationId, run.metrics);
  // A helper shares both of these with the run that started it, which
  // sees to them at its own end; so do the cards of a Flow.
  if (!opts.egressState) {
    rememberConversationContent(
      opts.conversationId,
      transcript.messages,
      access.egressState,
    );
  }
  if (!opts.runTasks) await run.tasks.stopAll();
}
