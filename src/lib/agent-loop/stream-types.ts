/* ── Shared streaming chat types ───────────────────────────────────────────
 *
 * The result/partial shapes are produced by both backend clients
 * (Ollama NDJSON and MLX OpenAI-SSE) and consumed by the agent runner, so
 * they live here rather than inside one client.
 */

import type { ToolCall } from "../../types";

/** Aggregated result of one streaming tool-calling chat turn. */
export interface StreamChatResult {
  content: string;
  tool_calls: ToolCall[];
  prompt_eval_count?: number;
  eval_count?: number;
  /** The reply stopped at the length limit. A tool call cut off this way is
   *  missing from `tool_calls`, and usually from `content` too. */
  truncated?: boolean;
  /** The model wrote a tool call its server could not read: what the server
   *  said about it. Nothing of the call is in `tool_calls`. */
  unreadableCall?: string;
}

/** An in-flight tool call being assembled from streamed chunks. */
export interface PartialToolCall {
  id?: string;
  type?: "function";
  function: {
    name: string;
    arguments: unknown;
    _argStr?: string;
  };
}
