import { useCallback, useRef } from "react";
import { UNKNOWN_PROVENANCE } from "../lib/agent-loop/pasted-text";
import { loadRoutes } from "../lib/chat-router";
import { privateContextAllowed } from "../lib/cloud-sharing";
import { logDiag } from "../lib/diagnostics";
import { inferenceGate } from "../lib/inference-gate";
import {
  formatRecallBlock,
  getMemoryMode,
  getRagContextEnabled,
} from "../lib/memory-client";
import { runContextTokens } from "../lib/model-context-lookup";
import { isCloudModel, isOllamaCloudModel } from "../lib/model-locality";
import { api, type CheckpointTurn } from "../lib/tauri-api";
import { useSettingsNow, useSettingsReader } from "../contexts/SettingsContext";
import type {
  ChatImage,
  Conversation,
  Memory,
  Message,
  MessageProvenance,
  ServerStatus,
} from "../types";
import { runAgentReply } from "./use-chat-send/agent-reply";
import { gatherForSend } from "./use-chat-send/gather";
import { useInFlightSend } from "./use-chat-send/in-flight";
import { outboundHistory } from "./use-chat-send/outbound";
import { streamPlainReply } from "./use-chat-send/plain-reply";
import { savePlainReply } from "./use-chat-send/save-plain-reply";
import { useSteering } from "./use-chat-send/steering";
import { chooseTarget, type RouteMemory } from "./use-chat-send/target";
import type {
  ActiveServer,
  ChatNumbers,
  ChatSend,
  ChatSendConfig,
  CurrentSend,
  ResumedRun,
} from "./use-chat-send/types";
import { resumedHistory, saveUserTurn } from "./use-chat-send/user-turn";
import { useEvent } from "./useEvent";

export type {
  ChatSend,
  ChatSendConfig,
  CloudSendRequest,
} from "./use-chat-send/types";

const BUSY_ELSEWHERE =
  "Another chat is still being answered. Wait for it to finish or stop it there, then send again.";

const isActive = (s: ServerStatus | null): s is ActiveServer =>
  !!s?.running && !!s.model;

/** Memories that were used stay ahead of ones that never are. */
function touchMemories(used: Memory[]) {
  if (used.length === 0) return;
  api.touchMemories(used.map((m) => m.id)).catch((err) =>
    logDiag({
      level: "warn",
      source: "memory-recall",
      message: "touchMemories failed — recency scores may be stale",
      detail: err,
    }),
  );
}

/**
 * Sends chat messages and has them answered, by a plain reply or an agent run.
 * The returned callbacks have stable identity (via `useEvent`) yet always
 * observe the latest config. A send goes on while the user looks at another
 * chat: it keeps the config it started with, and asks before every write to
 * the screen whether its own chat is shown.
 */
export function useChatSend(config: ChatSendConfig): ChatSend {
  const readSettings = useSettingsReader();
  const settingsNow = useSettingsNow();
  const {
    begin,
    endPlainReply,
    plainReplyRuns,
    busyElsewhere,
    liveReply,
    abort,
  } = useInFlightSend();
  const routeMemoryRef = useRef<RouteMemory>({
    sticky: new Map(),
    cloudApproved: new Set(),
  });
  const canSend = useEvent(() => {
    if (!busyElsewhere(config.convRef.current?.id ?? null)) return true;
    config.setErr(BUSY_ELSEWHERE);
    return false;
  });
  const { openInbox, injectSteering } = useSteering(canSend);

  /** Gather what goes with a message, choose the model and have it answered.
   *  Returns the message a plain reply added to the chat. */
  const answer = async (
    send: CurrentSend,
    asAgent: boolean,
    resume: ResumedRun | undefined,
  ): Promise<Message | undefined> => {
    const { isShown } = send;
    const { convParams, setStreaming, setAgentStatus } = config;
    const { id: convId } = send.conv;
    const memoryMode = getMemoryMode();

    const { memories, decision, excerpts } = await gatherForSend(send, {
      withMemories: memoryMode !== "off",
      // Agent mode has a tool for searching the documents.
      withDocuments: getRagContextEnabled() && !asAgent,
      workspaceRoot: config.workspaceRoot,
      // Agent mode keeps the active model.
      routes: config.routingEnabled && !asAgent ? loadRoutes() : [],
      stickyRouteId: routeMemoryRef.current.sticky.get(convId) ?? null,
    });
    let recallBlock = formatRecallBlock(memories);
    if (isShown()) config.setRecalled(memories);
    touchMemories(memories);

    const target = await chooseTarget(
      send,
      decision,
      routeMemoryRef.current,
      config,
    );
    if (!target) {
      if (send.finish()) {
        if (asAgent) setAgentStatus("idle");
        else setStreaming(undefined);
      }
      return;
    }

    // Private context (profile, memories, document excerpts) goes to a cloud
    // target only when the user switched that sharing on.
    const allow = privateContextAllowed(
      isCloudModel(target.backend, target.model),
    );
    if (!allow.memories) {
      recallBlock = null;
      if (isShown()) config.setRecalled([]);
    }
    const outbound = await outboundHistory(send, {
      target,
      asAgent,
      systemPrompt: convParams.system_prompt,
      readProfile: allow.profile ? readSettings : null,
      recallBlock,
      excerpts: allow.documents ? excerpts : [],
    });

    // The system prompt is already in the history.
    const params: ChatNumbers = {
      temperature: convParams.temperature,
      top_p: convParams.top_p,
      max_tokens: convParams.max_tokens,
    };
    // One number for both the prompt budget and, for a model Ollama runs on
    // this Mac, the request's num_ctx: when they differ the daemon silently
    // cuts the head of the prompt.
    const localOllama =
      target.backend === "ollama" && !isOllamaCloudModel(target.model);
    const contextTokens = await runContextTokens(target.model, target.backend);
    const keepAlive =
      (await readSettings().catch(() => null))?.ollama_keep_alive ?? "30m";
    const permits = (await readSettings().catch(() => null))?.inference_permits;
    if (typeof permits === "number" && Number.isFinite(permits)) {
      inferenceGate.setPermits(permits);
    }

    if (asAgent) {
      if (isShown()) setAgentStatus("thinking");
      await runAgentReply(
        send,
        {
          outbound,
          contextTokens,
          keepAlive,
          params,
          memoryMode,
          resume,
          inbox: openInbox(),
          readSettings,
          settingsNow,
        },
        config,
      );
      return;
    }

    const reply = await streamPlainReply(
      send,
      { target, localOllama, contextTokens, keepAlive, params },
      outbound.messages,
      config,
    );
    return savePlainReply(
      send,
      target,
      reply,
      { memoryMode, documentsUsed: outbound.documentsUsed },
      config,
    );
  };

  /**
   * Core send: save the user turn, gather what goes with it, choose the model
   * and have it answered.
   *
   * `priorHistory`, when supplied, overrides the React closure's `messages` —
   * the regenerate/edit callers have already truncated the message list but
   * those updates aren't visible here via the closure yet.
   *
   * With `resume` the send continues an interrupted agent run instead of
   * starting a fresh turn: `text` is the original prompt (for recall only) and
   * `priorHistory` the visible history that already holds it.
   *
   * `base` is the stored record of the message this send re-sends or edits.
   */
  const runSend = useEvent(
    async (
      text: string,
      images?: ChatImage[],
      priorHistory?: Message[],
      resume?: ResumedRun,
      base?: MessageProvenance,
    ): Promise<boolean | void> => {
      const { status, setErr, setStreaming, setAgentStatus } = config;
      const asAgent = config.agentMode && config.agentAvailable;

      if (!isActive(status)) {
        setErr("Start a model first");
        return false;
      }
      // The caller checks this too; without it a resume would fall through to
      // asking the original question again as plain chat.
      if (resume && !asAgent) {
        setErr(
          "Can't resume this run: turn on Agent mode with an agent-capable backend, then resume.",
        );
        return false;
      }
      if (!canSend()) return false;
      setErr(null);

      let conv: Conversation;
      try {
        conv = await config.ensureConversation();
      } catch (e) {
        setErr(`Failed to create conversation: ${e}`);
        return false;
      }

      // A reply still being written is cut off here and kept, ahead of the new
      // message.
      const cutOff = await endPlainReply(conv.id);
      let earlier = priorHistory ?? config.messages;
      if (cutOff && !priorHistory) earlier = [...earlier, cutOff];
      let baseHistory: Message[];
      if (resume) {
        baseHistory = resumedHistory(earlier);
      } else {
        try {
          baseHistory = [
            ...earlier,
            await saveUserTurn(conv.id, text, images, base),
          ];
        } catch (e) {
          setErr(`Failed to save message: ${e}`);
          return false;
        }
      }
      const isShown = () => config.convRef.current?.id === conv.id;
      if (isShown()) {
        config.setMessages(baseHistory);
        config.onUnsavedCode?.(null);
      }

      const send: CurrentSend = {
        text,
        images,
        conv,
        baseHistory,
        status,
        isShown,
        ...begin(conv.id, asAgent ? undefined : ""),
      };
      // Busy (with Stop) from here on: recall, routing and retrieval can take
      // a while before the first token.
      if (isShown()) {
        if (asAgent) setAgentStatus("thinking");
        else setStreaming("");
      }

      const answered = answer(send, asAgent, resume);
      await (asAgent ? answered : plainReplyRuns(answered));
    },
  );

  const send = useCallback(
    (text: string, images?: ChatImage[]) => runSend(text, images),
    [runSend],
  );
  const resend = useCallback(
    async (
      text: string,
      priorHistory: Message[],
      base?: MessageProvenance,
      images?: ChatImage[],
    ) => {
      await runSend(
        text,
        images,
        priorHistory,
        undefined,
        base ?? UNKNOWN_PROVENANCE,
      );
    },
    [runSend],
  );
  const resumeRun = useCallback(
    async (args: {
      prompt: string;
      priorHistory: Message[];
      runId: string;
      turns: CheckpointTurn[];
    }) => {
      await runSend(args.prompt, undefined, args.priorHistory, {
        runId: args.runId,
        turns: args.turns,
      });
    },
    [runSend],
  );

  return {
    send,
    resend,
    canSend,
    liveReply,
    resumeRun,
    abort,
    injectSteering,
  };
}
