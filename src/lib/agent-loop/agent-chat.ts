/* ── Backend-aware agent chat ──────────────────────────────────────────────
 *
 * The agent runner needs one tool-calling chat primitive that yields the same
 * `StreamChatResult` shape (content + merged tool_calls + token counts)
 * regardless of which LLM backend is active.
 *
 *  - ollama: NDJSON /api/chat (existing path, unchanged).
 *  - mlx:    OpenAI-compatible /v1/chat/completions with `tools`.
 *  - native: mistralrs in-process — `tools` are passed through the Rust
 *            request and tool calls come back via the `native-toolcalls`
 *            event (see `native-client.ts`).
 */

import { isOllamaCloudModel } from "../model-locality";
import { fitOllamaWindow } from "../model-context-lookup";
import { ollamaThink } from "../model-options";
import type { Message } from "../../types";
import type { AgentBackend, AgentRunOptions } from "./types";
import { localAgentMaxTokens, resolveAgentChatConfig } from "./types";
export type { ChatParams } from "./types";
import {
  OLLAMA_BASE,
  RETRY_BACKOFF_MS,
  RETRY_MAX,
  streamOllamaChat,
  toOllamaMessages,
} from "./ollama-client";
import type { StreamChatResult } from "./stream-types";
import { api } from "../tauri-api";
import { streamMlxAgentChat } from "../mlx-client";
import { streamNativeAgentChat } from "../native-client";
import { streamCustomAgentChat } from "../custom-client";
import {
  admitOllamaCloudChat,
  admitOllamaListener,
  OllamaListenerRefused,
  shouldBypassInferenceGate,
  withInferenceSlot,
} from "../inference-gate";

/**
 * Whether a model/backend pair routes to a cloud provider's infra (so it should
 * bypass the LOCAL-inference admission gate). Covers the OpenAI-compatible cloud
 * backends (`custom` / `openrouter`) AND Ollama `:cloud` model ids. Equivalent
 * to {@link shouldBypassInferenceGate}; named for the agent-loop call sites.
 */
export function isCloudBackend(
  backend: string | undefined | null,
  model: string | undefined | null,
): boolean {
  return shouldBypassInferenceGate(model, backend);
}

/**
 * One streaming, tool-calling chat turn against the active backend, with
 * 5xx/transient retry. `metricsOnRetry` is bumped each time a retry fires so
 * the runner can surface it. Errors after the final attempt propagate.
 */
export async function streamAgentChat(
  opts: AgentRunOptions,
  msgs: Message[],
  tools: readonly unknown[],
  signal: AbortSignal,
  onContentChunk: (delta: string) => void,
  onRetry: () => void,
): Promise<StreamChatResult> {
  const backend: AgentBackend = opts.backend ?? "ollama";
  const params = opts.params ?? null;
  // The user's own "Max tokens" wins; otherwise a local model gets room to
  // write a whole file in one call.
  const localParams = {
    ...params,
    max_tokens: params?.max_tokens ?? localAgentMaxTokens(opts.contextTokens),
  };

  // Item 1: gate LOCAL inference through the global admission semaphore so a
  // fan-out (subagents / flows) doesn't thrash one GPU/CPU. Cloud routes
  // (:cloud, custom, openrouter) bypass and run un-gated. The permit is held
  // ONLY around the per-attempt dispatch below — NOT around the retry loop (so
  // backoff never squats a permit) and NOT across a full runAgentLoop (so a
  // parent never holds a permit while awaiting a child subagent's turns).
  const bypassGate = isCloudBackend(backend, opts.model);
  // The per-attempt dispatch: one streaming, tool-calling turn against the
  // active backend. Wrapped in a thunk so it can run gated or un-gated.
  const dispatch = async (): Promise<StreamChatResult> => {
    if (backend === "mlx") {
      // The run's own model on MLX, whatever the chat has loaded right now.
      return await streamMlxAgentChat(
        {
          host: "",
          port: 0,
          running: true,
          ready: true,
          ...opts.serverStatus,
          backend: "mlx",
          model: opts.model || opts.serverStatus?.model || null,
        },
        msgs,
        tools,
        signal,
        onContentChunk,
        localParams,
      );
    }
    if (backend === "native") {
      // The built-in engine holds one model, perhaps not the one this run
      // (a Flow card, a subagent) was given.
      if (opts.model && (await api.nativeCurrentModel()) !== opts.model) {
        await api.nativeLoadModel(opts.model);
      }
      return await streamNativeAgentChat(
        msgs,
        tools,
        signal,
        onContentChunk,
        localParams,
      );
    }
    if (backend === "custom" || backend === "openrouter") {
      // OpenAI-compatible cloud backend, routed through Rust. For `openrouter`
      // the backend id is fixed and `opts.model` is the catalogue model (passed
      // as the per-call override); for a user `custom` backend, `opts.model`
      // carries the CustomBackend id and the model is resolved from settings.
      // Mirrors the plain-chat dispatch in `useChatSend`.
      const isOpenRouter = backend === "openrouter";
      const backendId = isOpenRouter ? "openrouter" : opts.model;
      const modelOverride = isOpenRouter ? opts.model : undefined;
      return await streamCustomAgentChat(
        backendId,
        msgs,
        tools,
        signal,
        onContentChunk,
        params,
        modelOverride,
      );
    }
    // Default: Ollama. Base AgentChatConfig resolved once; per-conversation
    // params override individual fields (resolveAgentChatConfig handles the
    // null-fallthrough). Applied uniformly with the mlx/native paths.
    const cfg = resolveAgentChatConfig(localParams);
    // Cloud-routing models (kimi-k2.6:cloud, deepseek-v4-pro:cloud, …) run
    // on the provider's own infra with server-side defaults. The cloud
    // passthrough re-validates each request strictly and has been observed
    // to reject Ollama's `options` payload outright with the cryptic
    // "Value looks like object, but can't find closing '}' symbol" 400 —
    // even when every value is well-formed. Skip per-request tuning on
    // those routes; local-only Ollama models still honour it.
    const isCloud = isOllamaCloudModel(opts.model);
    const ollamaOptions: Record<string, unknown> = {};
    if (!isCloud) {
      if (cfg.temperature != null) ollamaOptions.temperature = cfg.temperature;
      if (cfg.top_p != null) ollamaOptions.top_p = cfg.top_p;
      if (cfg.max_tokens != null) ollamaOptions.num_predict = cfg.max_tokens;
      // The resolved per-model context
      // (opts.contextTokens — the SAME number the runner budgets prompts
      // to) wins over the static config default. Mismatch here was the
      // silent-truncation bug: budgeting to a 128k window while telling
      // the daemon num_ctx=8192 head-truncated the system prompt + tool
      // schemas on long runs. Keep the value stable per model — Ollama
      // reloads the model whenever num_ctx changes between requests.
      const numCtx = opts.contextTokens ?? cfg.context_size;
      if (numCtx != null) ollamaOptions.num_ctx = numCtx;
      await fitOllamaWindow(opts.model, numCtx ?? undefined);
    }
    // Same trick on the top-level body: a cloud passthrough that sees
    // `tools: []` for a model that doesn't support tools also barfs
    // on the schema check. Only include `tools` when we have any.
    const body: Record<string, unknown> = {
      model: opts.model,
      messages: toOllamaMessages(msgs),
    };
    if (Object.keys(ollamaOptions).length > 0) {
      body.options = ollamaOptions;
    }
    // keep_alive keeps the local model resident between turns (no cold
    // reload). LOCAL ONLY — the cloud passthrough rejects extra top-level
    // fields the same way it rejects `options` (cryptic 400). Gated here, not
    // in streamOllamaChat, so cloud routes never carry it.
    if (!isCloud) {
      // Settings-driven (default "30m" — the daemon's own 5m default made
      // idle reloads of 20-60GB models routine).
      body.keep_alive = opts.keepAlive ?? "30m";
    }
    if (Array.isArray(tools) && tools.length > 0) {
      body.tools = tools;
    }
    // Only when the user chose a level.
    const think = ollamaThink(opts.model);
    if (think !== undefined) body.think = think;
    // Who listens on Ollama's port is checked again here, after any wait for
    // the slot and on every retry, right before the request goes out; a run
    // stopped meanwhile sends nothing.
    await admitOllamaListener();
    if (signal.aborted) throw new Error("aborted");
    return await streamOllamaChat(
      `${OLLAMA_BASE}/api/chat`,
      body,
      signal,
      onContentChunk,
    );
  };

  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
    if (signal.aborted) throw new Error("aborted");
    try {
      if (backend === "ollama") {
        // Ollama Cloud models while a proxy is set: see inference-gate.ts. A
        // run may ask only when its egress rule lets a person answer (absent
        // = an interactive run); Flow cards and remote runs are refused.
        // Outside the slot, so a question never holds it.
        await admitOllamaCloudChat(opts.model, {
          askPerson:
            opts.egressPolicy === undefined || opts.egressPolicy.mode === "ask",
          signal,
        });
      }
      // Gate the dispatch on the local-inference semaphore; cloud routes run
      // un-gated. The permit is acquired INSIDE the loop body around a single
      // attempt only, so retry backoff (handled below, outside the slot) never
      // holds a permit while sleeping.
      return bypassGate
        ? await dispatch()
        : await withInferenceSlot(signal, dispatch);
    } catch (e) {
      lastErr = e;
      if (signal.aborted) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      // Retry only known-transient failures: an explicit 5xx response, or a
      // genuine network/connection error. Everything else — 4xx, aborts,
      // parse errors, and generic thrown errors — propagates immediately so a
      // non-idempotent turn is never silently re-streamed.
      //
      // Two 5xx shapes occur across backends and BOTH must match:
      //   - Ollama / MLX format the status as "<code>:" e.g. "Ollama 503: ...".
      //   - The custom / OpenRouter backend (Rust) formats reqwest's
      //     StatusCode Display, which renders the reason phrase: e.g.
      //     "custom backend 503 Service Unavailable: ...". Here the colon
      //     follows the reason phrase, not the digits, so a digits-then-colon
      //     pattern alone misses every cloud-backend 5xx (zero retries on the
      //     entire cloud agent path). Accept a 5xx code followed by EITHER a
      //     colon OR a space + capitalized reason word (reqwest Display), which
      //     covers both without matching incidental 3-digit numbers in prose.
      const is5xx = /\b5\d\d(?::| [A-Z])/.test(msg);
      const isAbort =
        (e instanceof Error && e.name === "AbortError") ||
        /\baborted\b/i.test(msg);
      // A `fetch` connection failure surfaces as a TypeError; the request
      // timeout helper throws "... timed out". Both are transient transport
      // faults, not response errors.
      // Nothing listening on Ollama's port (it may be restarting) is retried
      // like a refused connection; the next attempt checks the port again.
      const isNetwork =
        !isAbort &&
        ((e instanceof TypeError && !/\b\d{3}:/.test(msg)) ||
          (e instanceof OllamaListenerRefused && e.notListening) ||
          /timed out/i.test(msg));
      const isRetriable = is5xx || isNetwork;
      if (isRetriable && attempt < RETRY_MAX) {
        onRetry();
        await new Promise((r) =>
          setTimeout(r, RETRY_BACKOFF_MS * (attempt + 1)),
        );
        continue;
      }
      throw e;
    }
  }
  throw lastErr ?? new Error("agent chat failed");
}
