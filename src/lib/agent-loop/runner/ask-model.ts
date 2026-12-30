import type { Message, ToolCall } from "../../../types";
import { logDiag } from "../../diagnostics";
import { isOllamaCloudModel } from "../../model-locality";
import { streamAgentChat } from "../agent-chat";
import { applyContextBudget } from "../context-manager";
import type { StreamChatResult } from "../stream-types";
import type { AgentRun } from "./run";
import { stripUnpairedToolCalls } from "./transcript";

export interface ModelReply {
  text: string;
  calls: ToolCall[];
  /** Calls left out because the model's route takes one at a time. */
  droppedCalls: number;
  /** The reply stopped at the length limit. */
  truncated: boolean;
  /** What the server said about a tool call it could not read. */
  unreadableCall?: string;
}

/**
 * The messages without their screenshots, except in the two newest that hold
 * any: the model needs the latest screen to choose its next action, and all of
 * them would pass its image limit. Done before the context is budgeted, which
 * does not see how much a picture weighs. The conversation keeps every image.
 */
function withNewestPictures(messages: Message[]): Message[] {
  let kept = 0;
  let out: Message[] | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m.images?.length) continue;
    if (kept < 2) {
      kept++;
      continue;
    }
    if (!out) out = messages.slice();
    const { images: _dropped, ...withoutImages } = m;
    out[i] = withoutImages;
  }
  return out ?? messages;
}

/**
 * What the next request carries: a copy of the conversation cut to the model's
 * context window, the system prompt kept whole, tool results fenced and role
 * tokens inert. The fence goes on after the cut, so a shortened result keeps
 * its closing tag.
 */
function composeRequest(run: AgentRun, tools: readonly unknown[]): Message[] {
  const { opts } = run;
  const budgeted = applyContextBudget(withNewestPictures(run.transcript.messages), {
    model: opts.model,
    contextTokens: opts.contextTokens,
    tools,
    request: run.request,
  });
  if (budgeted.trimmed) {
    logDiag({
      level: "info",
      source: "agent-context",
      message:
        `Context budget applied: ${budgeted.estimatedBefore} → ` +
        `${budgeted.estimatedAfter} est. tokens (budget ${budgeted.budget})`,
      detail: {
        toolResultsTruncated: budgeted.toolResultsTruncated,
        turnsCollapsed: budgeted.turnsCollapsed,
      },
    });
  }
  // Collapsing old turns can part a call from its result, which the server
  // refuses. Untrimmed messages are paired already.
  return run.wire.prepare(
    budgeted.trimmed
      ? stripUnpairedToolCalls(budgeted.messages)
      : budgeted.messages,
  );
}

/**
 * Send the conversation and read the model's reply; null when the run was
 * stopped meanwhile. Text still being written goes only to `onAssistantDelta`,
 * and `onStreamReset` tells the display to drop it when the request is sent
 * again; `onUpdate` reports finished messages.
 */
export async function askModel(run: AgentRun): Promise<ModelReply | null> {
  const { opts, metrics } = run;
  const started = performance.now();
  const tools = run.replies.codeBlockOnly ? [] : run.access.tools;
  const messages = composeRequest(run, tools);
  let result: StreamChatResult;
  try {
    result = await streamAgentChat(
      opts,
      messages,
      tools,
      opts.signal,
      (delta) => {
        opts.onAssistantDelta?.(delta);
      },
      () => {
        metrics.retries++;
        opts.onStreamReset?.();
      },
    );
  } catch (e) {
    if (opts.signal.aborted) return null;
    throw e;
  }
  metrics.totalLlmMs += performance.now() - started;
  const { prompt_eval_count: promptTokens, eval_count: replyTokens } = result;
  if (typeof promptTokens === "number") metrics.promptTokens += promptTokens;
  if (typeof replyTokens === "number") metrics.completionTokens += replyTokens;
  opts.onMetrics?.({ ...metrics });

  // Models on Ollama Cloud (kimi-k2.6:cloud, deepseek-v4-pro:cloud, …) refuse
  // the next request when one turn holds several calls ("Value looks like
  // object, but can't find closing '}' symbol"), so only the first is taken.
  // The model is told, and sends the others again. Other routes take them all.
  const all = result.tool_calls;
  const oneAtATime = isOllamaCloudModel(opts.model) && all.length > 1;
  return {
    text: result.content,
    calls: oneAtATime ? [all[0]] : all,
    droppedCalls: oneAtATime ? all.length - 1 : 0,
    truncated: result.truncated === true,
    unreadableCall: result.unreadableCall,
  };
}
