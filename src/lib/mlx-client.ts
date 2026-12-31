import { isOllamaCloudModel } from "./model-locality";
import { admitOllamaCloudChat } from "./inference-gate";
import type { Message, ServerStatus, ToolCall } from "../types";
import {
  finalizeToolCalls,
  mergeToolCallChunk,
  toolCallIndex,
} from "./agent-loop/tool-call-merge";
import type {
  PartialToolCall,
  StreamChatResult,
} from "./agent-loop/stream-types";
import type { ChatParams } from "./agent-loop/types";
import { resolveAgentChatConfig } from "./agent-loop/types";
import { toOpenAiMessages } from "./openai-messages";
import { firstAnswerMs } from "./model-context-lookup";
import { mlxThinking, ollamaThink } from "./model-options";
import { withInactivityTimeout } from "./signal-utils";
import { iterLines, readLines } from "./stream-lines";
import { api } from "./tauri-api";

/** Server-reported reply stats, surfaced on the FINAL chunk when available
 *  (Ollama /api/chat done-frame; /v1 with stream_options.include_usage). */
export interface ReplyUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  /** Pure decode time (ns→ms on capture) — the honest tok/s denominator. */
  eval_duration_ms?: number;
  prompt_eval_duration_ms?: number;
  /** >0 means the model was cold-loaded for this request. */
  load_duration_ms?: number;
}

export interface ChatChunk {
  delta: string;
  done: boolean;
  usage?: ReplyUsage;
}

// Time-to-first-byte cap. Aborts the request if the server hasn't replied
// with response headers within this window — prevents the UI from wedging
// on a dead Ollama / MLX daemon. Streaming itself isn't bounded; tokens
// arriving keeps the connection alive. Bumped from 30s → 5min because
// huge models (60+ GB) take minutes to cold-load before MLX sends headers.
// A long conversation gets more: see `firstAnswerMs`.
// Mid-stream inactivity cap. Once headers arrive, abort if NO token arrives for
// this long — a stalled MLX server (no server-side cancel exists) would
// otherwise wedge the agent loop until the user hits Stop. Generous enough that
// a slow heavy model between tokens never trips it.
const STREAM_IDLE_TIMEOUT_MS = 120_000;
// The same cap when tools are offered. The server sends a tool call only once it
// is complete, so a long file being written is minutes without a token.
const TOOL_STREAM_IDLE_TIMEOUT_MS = 900_000;

/** Settle with `p`, or reject as soon as `signal` aborts. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () =>
      reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/**
 * URL and headers for one OpenAI-compatible chat request. The app's MLX server
 * listens on a port chosen per launch and answers only with that launch's
 * secret, so both come from Rust for every request (switching the server to
 * `status.model` if another model is loaded). Other backends use host:port.
 */
async function chatTarget(
  status: ServerStatus,
  signal: AbortSignal,
): Promise<{ url: string; headers: Record<string, string> }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (status.backend !== "mlx") {
    return {
      url: `http://${status.host}:${status.port}/v1/chat/completions`,
      headers,
    };
  }
  if (!status.model) throw new Error("No MLX model is selected");
  const access = await untilAborted(api.mlxEndpoint(status.model), signal);
  headers.Authorization = `Bearer ${access.token}`;
  return { url: `${access.base_url}/v1/chat/completions`, headers };
}

export async function* streamChat(
  status: ServerStatus,
  messages: Message[],
  opts: {
    temperature?: number;
    topP?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    /** A person at this window can be asked (see `admitOllamaCloudChat`). */
    askPerson?: boolean;
  } = {},
): AsyncGenerator<ChatChunk> {
  if (status.backend !== "mlx") {
    // Ollama Cloud models while a proxy is set: see inference-gate.ts.
    await admitOllamaCloudChat(status.model, {
      askPerson: opts.askPerson,
      signal: opts.signal,
    });
  }
  const body: Record<string, unknown> = {
    model: status.model,
    stream: true,
    temperature: opts.temperature ?? 0.7,
    max_tokens: opts.maxTokens ?? 2048,
    messages: toOpenAiMessages(messages),
  };
  if (opts.topP != null) body.top_p = opts.topP;
  // Ollama-only: keep the model resident between turns so the 2nd+ message
  // doesn't pay a multi-second cold reload. `keep_alive` is an Ollama extension
  // its OpenAI-compat endpoint honors; gated to ollama so MLX's stricter server
  // never sees an unknown field. Request-level value — doesn't override a
  // daemon the user tuned more aggressively.
  if (status.backend === "ollama" && !isOllamaCloudModel(status.model)) {
    body.keep_alive = "5m";
  }
  if (status.backend === "ollama" && status.model) {
    // Only when the user chose a level; this endpoint's name for it.
    const think = ollamaThink(status.model);
    if (think !== undefined) body.reasoning_effort = think || "none";
  }
  if (status.backend === "mlx" && status.model) {
    const thinking = mlxThinking(status.model);
    if (thinking) body.chat_template_kwargs = thinking;
  }

  // Inactivity watchdog: a generous first-byte/cold-load window, then a
  // shorter per-token idle cap (re-armed on every chunk). Aborts a stalled
  // server instead of streaming forever.
  const to = withInactivityTimeout(
    opts.signal,
    STREAM_IDLE_TIMEOUT_MS,
    "MLX stream stalled",
  );
  const payload = JSON.stringify(body);
  const answerMs = firstAnswerMs(payload.length);
  to.kick(answerMs);
  try {
    const { url, headers } = await chatTarget(status, to.signal);
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: payload,
      signal: to.signal,
    });
    // Headers arrived — switch from the cold-load window to the idle cadence.
    to.kick(answerMs); // it may still be reading; each line re-arms the idle cap

    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => "");
      throw new Error(`server ${res.status}: ${txt}`);
    }

    // Reasoning-model capture: some "thinking" models (R1, Qwen3, gpt-oss) stream
    // the chain-of-thought in a SEPARATE OpenAI-style `delta.reasoning` /
    // `reasoning_content` field instead of inline `<think>…</think>`. We wrap that
    // stream in literal `<think>…</think>` sentinels and emit it BEFORE the answer
    // so it travels in the persisted content; MessageList splits it back out into a
    // collapsed "Thought for a moment" disclosure. A model that emits no `content`
    // at all (only reasoning) still surfaces its chain-of-thought this way rather
    // than dropping the reply as empty. Models that already inline `<think>` tags
    // need no special handling — those tags pass through untouched.
    let reasoningOpen = false;
    let reasoningChars = 0;
    const REASONING_CAP = 1 << 20;

    for await (const raw of iterLines(res.body.getReader())) {
      to.kick(); // reset the idle timer on each received line
      const line = raw.trim();
      if (!line || !line.startsWith("data:")) continue;

      const payload = line.slice(5).trim();
      if (payload === "[DONE]") {
        if (reasoningOpen) {
          yield { delta: "</think>", done: false };
          reasoningOpen = false;
        }
        yield { delta: "", done: true };
        return;
      }
      try {
        const obj = JSON.parse(payload);
        const d = obj?.choices?.[0]?.delta ?? {};
        const content: string = d?.content ?? "";
        const reasoning: string = d?.reasoning ?? d?.reasoning_content ?? "";
        // Reasoning arrives first (and may interleave with no content yet).
        // Open a single `<think>` span, stream the chain-of-thought into it,
        // then close it the moment real content starts.
        if (reasoning && !content && reasoningChars < REASONING_CAP) {
          if (!reasoningOpen) {
            yield { delta: "<think>", done: false };
            reasoningOpen = true;
          }
          reasoningChars += reasoning.length;
          yield { delta: reasoning, done: false };
        }
        if (content) {
          if (reasoningOpen) {
            yield { delta: "</think>\n\n", done: false };
            reasoningOpen = false;
          }
          yield { delta: content, done: false };
        }
      } catch {
        // skip keepalives
      }
    }
    if (reasoningOpen) yield { delta: "</think>", done: false };
    yield { delta: "", done: true };
  } finally {
    to.clear();
  }
}

/**
 * Agent-mode chat against an MLX `mlx_lm.server` (OpenAI-compatible) endpoint.
 *
 * Unlike `streamChat`, this accepts a `tools` parameter and parses streaming
 * `tool_calls` deltas, returning the same `StreamChatResult` shape the agent
 * runner consumes from Ollama. tool_call deltas in the OpenAI streaming format
 * arrive piecewise (name first, then argument fragments) keyed by `index` —
 * we reuse the Ollama merge helper to accumulate them.
 */
export async function streamMlxAgentChat(
  status: ServerStatus,
  messages: Message[],
  tools: readonly unknown[],
  signal: AbortSignal,
  onContentChunk: (delta: string) => void,
  params?: ChatParams | null,
): Promise<StreamChatResult> {
  // Shared AgentChatConfig base; per-conversation params override fields.
  const cfg = resolveAgentChatConfig(params);
  const body: Record<string, unknown> = {
    model: status.model,
    stream: true,
    temperature: cfg.temperature,
    top_p: cfg.top_p,
    max_tokens: cfg.max_tokens,
    messages: toOpenAiMessages(messages),
  };
  if (tools.length > 0) body.tools = tools;
  const thinking = status.model ? mlxThinking(status.model) : undefined;
  if (thinking) body.chat_template_kwargs = thinking;

  // Inactivity watchdog (see streamChat): generous cold-load window, then a
  // per-token idle cap so a stalled MLX server can't wedge the agent loop.
  const to = withInactivityTimeout(
    signal,
    tools.length > 0 ? TOOL_STREAM_IDLE_TIMEOUT_MS : STREAM_IDLE_TIMEOUT_MS,
    "MLX stream stalled",
  );
  const payload = JSON.stringify(body);
  const answerMs = firstAnswerMs(payload.length);
  to.kick(answerMs);
  try {
    const { url, headers } = await chatTarget(status, to.signal);
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: payload,
      signal: to.signal,
    });
    to.kick(answerMs); // it may still be reading; each line re-arms the idle cap

    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => "");
      throw new Error(`MLX ${res.status}: ${txt}`);
    }

    // TODO: best-effort server-side cancel on abort. The native runtime mirrors
    // this pattern in `native-client.ts` (listens for `signal.abort` and calls
    // `api.nativeCancelChat(opId)` so the backend stops generating). MLX's
    // OpenAI-compatible `mlx_lm.server` does NOT currently expose a parallel
    // cancel endpoint — no `mlx_cancel` / `mlxCancelChat` invocation is wired
    // in `tauri-api.ts`. Aborting the fetch here closes the HTTP connection
    // but the MLX process keeps generating until the request completes
    // upstream. If a cancel command is added later (mirroring native), wire it
    // here via `signal.addEventListener("abort", …)` the same way.

    let content = "";
    const toolAcc: PartialToolCall[] = [];
    let promptTok: number | undefined;
    let evalTok: number | undefined;
    let sawDone = false;
    let truncated = false;
    // Shown while the model works and kept out of the returned `content`, which
    // is sent again as history, as for Ollama (see ollama-client.ts).
    let thinkingOpen = false;

    const processPayload = (payload: string) => {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return; // skip keepalives / malformed lines
      }
      const choices = obj.choices as Array<Record<string, unknown>> | undefined;
      if (choices?.[0]?.finish_reason === "length") truncated = true;
      const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
      if (delta) {
        const c = delta.content;
        const said = typeof c === "string" && c.length > 0;
        const thought = delta.reasoning ?? delta.reasoning_content;
        if (typeof thought === "string" && thought.length > 0 && !said) {
          if (!thinkingOpen) onContentChunk("<think>");
          thinkingOpen = true;
          onContentChunk(thought);
        }
        if (said) {
          if (thinkingOpen) onContentChunk("</think>\n\n");
          thinkingOpen = false;
          content += c;
          onContentChunk(c);
        }
        const tcs = delta.tool_calls as
          | Array<Partial<ToolCall> & { index?: number }>
          | undefined;
        if (Array.isArray(tcs)) {
          tcs.forEach((tc, i) => {
            const idx = toolCallIndex(tc, i);
            mergeToolCallChunk(toolAcc, idx, tc);
          });
        }
      }
      const usage = obj.usage as Record<string, unknown> | undefined;
      if (usage) {
        if (typeof usage.prompt_tokens === "number")
          promptTok = usage.prompt_tokens;
        if (typeof usage.completion_tokens === "number")
          evalTok = usage.completion_tokens;
      }
    };

    await readLines(res.body.getReader(), (rawLine) => {
      to.kick(); // reset the idle timer on each received line
      if (sawDone) return;
      const line = rawLine.trim();
      if (!line || !line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") {
        sawDone = true;
        return;
      }
      processPayload(payload);
    });
    if (thinkingOpen) onContentChunk("</think>");

    return {
      content,
      tool_calls: finalizeToolCalls(toolAcc),
      prompt_eval_count: promptTok,
      eval_count: evalTok,
      truncated,
    };
  } finally {
    to.clear();
  }
}
