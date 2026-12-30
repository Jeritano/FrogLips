import { applyContextBudget } from "../../lib/agent-loop/context-manager";
import { targetStatus } from "../../lib/chat-router";
import { streamCustomChat } from "../../lib/custom-client";
import { logDiag } from "../../lib/diagnostics";
import { streamChat, type ChatChunk } from "../../lib/mlx-client";
import { streamNativeChat } from "../../lib/native-client";
import { streamOllamaPlain } from "../../lib/ollama-plain-client";
import type { Message, ServerStatus } from "../../types";
import type { SendTarget } from "./target";
import type { ChatNumbers } from "./types";

/** User messages whose pictures are sent again with every request. */
const IMAGE_TURNS_SENT = 2;

/**
 * Fit a plain chat into the model's window: pictures only of the two most
 * recent messages that carry any (the token estimate cannot see their weight),
 * then old turns collapse instead of the backend cutting the head of the
 * prompt. Works on copies; the shown and saved chat is not changed.
 */
export function fitPlainHistory(
  history: Message[],
  model: string,
  contextTokens: number | undefined,
): Message[] {
  let fitted = history;
  let imageTurnsKept = 0;
  let stripped: Message[] | null = null;
  for (let i = fitted.length - 1; i >= 0; i--) {
    const m = fitted[i];
    if (m.role !== "user" || !m.images?.length) continue;
    if (imageTurnsKept < IMAGE_TURNS_SENT) {
      imageTurnsKept++;
      continue;
    }
    if (!stripped) stripped = fitted.slice();
    const { images: _dropped, ...withoutImages } = m;
    stripped[i] = withoutImages;
  }
  if (stripped) fitted = stripped;
  const budgeted = applyContextBudget(fitted, { model, contextTokens });
  if (budgeted.trimmed) {
    logDiag({
      level: "info",
      source: "chat-send",
      message:
        `Context budget applied (plain chat): ${budgeted.estimatedBefore} → ` +
        `${budgeted.estimatedAfter} est. tokens (budget ${budgeted.budget})`,
    });
  }
  return budgeted.messages;
}

export interface PlainRequest {
  target: SendTarget;
  /** The target is a model Ollama runs on this Mac. */
  localOllama: boolean;
  contextTokens: number | undefined;
  keepAlive: string;
  params: ChatNumbers;
}

/** Ask the target's backend for a plain reply. */
export function openPlainStream(
  request: PlainRequest,
  status: ServerStatus,
  history: Message[],
  signal: AbortSignal,
): AsyncIterable<ChatChunk> {
  const { backend, model } = request.target;
  const temperature = request.params.temperature ?? undefined;
  const topP = request.params.top_p ?? undefined;
  const maxTokens = request.params.max_tokens ?? undefined;
  switch (backend) {
    case "openrouter":
      // One backend id for all its models; the picked one goes along.
      return streamCustomChat("openrouter", history, {
        model,
        signal,
        temperature,
        top_p: topP,
        maxTokens,
      });
    case "custom":
      // `model` carries the id of the user's custom backend.
      return streamCustomChat(model, history, {
        signal,
        temperature,
        top_p: topP,
        maxTokens,
      });
    case "native":
      return streamNativeChat(history, {
        signal,
        temperature,
        top_p: topP,
        maxTokens,
      });
  }
  // The active server's address, unless a route went to another backend.
  const server = targetStatus(status, backend, model);
  if (request.localOllama) {
    // Native /api/chat: the only Ollama endpoint that honors num_ctx. /v1
    // ignores it, and the daemon then cuts long prompts without a word.
    return streamOllamaPlain(server.host, server.port, model, history, {
      signal,
      temperature,
      topP,
      maxTokens,
      numCtx: request.contextTokens,
      keepAlive: request.keepAlive,
      askPerson: true,
    });
  }
  return streamChat(server, history, {
    signal,
    temperature,
    topP,
    maxTokens,
    askPerson: true,
  });
}
