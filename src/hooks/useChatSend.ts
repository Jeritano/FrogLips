import {
  asksWhichModel,
  DEFAULT_PROMPT,
  identityPrompt,
} from "../lib/model-identity";
import { useCallback, useRef } from "react";
import { api, type CheckpointTurn } from "../lib/tauri-api";
import { streamChat } from "../lib/mlx-client";
import { streamOllamaPlain } from "../lib/ollama-plain-client";
import { runContextTokens } from "../lib/model-context-lookup";
import { streamNativeChat } from "../lib/native-client";
import { streamCustomChat } from "../lib/custom-client";
import {
  inferenceGate,
  shouldBypassInferenceGate,
} from "../lib/inference-gate";
import {
  cloudProviderLabel,
  isCloudModel,
  isOllamaCloudModel,
  mayRunOnThisMac,
  modelPlacePhrase,
} from "../lib/model-locality";
import { resolveModelLocality } from "../lib/model-locality-resolve";
// The agent-loop package (runner + dispatch +
// tools, ~55 KB minified) is the largest first-party block that used to ride
// the boot chunk. Load it on first agent-mode send instead; `import()`
// resolves from the module cache after that. Type imports below are erased
// at compile time and keep nothing eager.
const loadAgentLoop = () => import("../lib/agent-loop");
import { applyContextBudget } from "../lib/agent-loop/context-manager";
import type {
  AgentBackend,
  AgentMetrics,
  AgentRunOptions,
  AgentStatus,
  ConfirmDecision,
} from "../lib/agent-loop";
import type {
  ChatImage,
  Conversation,
  ConversationParams,
  Memory,
  Message,
  MessageProvenance,
  RagHit,
  ServerStatus,
} from "../types";
import {
  UNKNOWN_PROVENANCE,
  captureProvenance,
} from "../lib/agent-loop/pasted-text";
import type { SteeringMessage } from "../lib/agent-loop/types";
import {
  getMemoryMode,
  recall,
  formatRecallBlock,
  extractFacts,
  saveMemory,
  getRagContextEnabled,
  retrieveRagContext,
  formatRagContextBlock,
} from "../lib/memory-client";
import { logDiag } from "../lib/diagnostics";
import { buildReplyStat, setReplyStat } from "../lib/reply-stats";
import { formatUserProfile } from "../lib/user-profile";
import { attachReferenceData } from "../lib/reference-data";
import {
  loadRoutes,
  routeChatMessage,
  targetStatus,
  type RouteDecision,
} from "../lib/chat-router";
import { loadAllPresets } from "../lib/agent-presets";
import { privateContextAllowed } from "../lib/cloud-sharing";
import { replyProvenance, turnHasExternalContent } from "../lib/auto-memory-trust";
import {
  loadRunSettings,
  mergeResumeSettings,
  saveRunSettings,
} from "../lib/run-settings";
import type { AgentSettings } from "./useAgentSettings";
import { useEvent } from "./useEvent";
import { unsavedCodeNote, type UnsavedCode } from "../lib/unsaved-code";
import { useSettingsNow, useSettingsReader } from "../contexts/SettingsContext";
import { fullAccessOn } from "../lib/agent-loop/full-access";
import { allowlistFromSelection } from "../lib/agent-loop/allowlist";

/** What a send to a cloud model carries, for the confirmation copy. */
function cloudIncludes(): string[] {
  const a = privateContextAllowed(true);
  const out = ["your message", "this conversation's earlier messages"];
  if (a.profile) out.push("your About You profile");
  if (a.memories) out.push("recalled memories");
  if (a.documents) out.push("indexed document excerpts");
  return out;
}

function tmpKey(): string {
  return `tmp:${crypto.randomUUID()}`;
}

/** Resolve the active server backend string to an agent-loop {@link AgentBackend}.
 *  mlx/native/custom/openrouter pass through; everything else (plain ollama and
 *  the ollama `:cloud` tags, which run on the `ollama` backend) maps to ollama. */
function resolveAgentBackend(backend: string | null): AgentBackend {
  return backend === "mlx" ||
    backend === "native" ||
    backend === "custom" ||
    backend === "openrouter"
    ? backend
    : "ollama";
}

/** A stream that gave up by itself: a user Stop aborts the send's own signal,
 *  an idle watchdog does not (WKWebView reports it as a plain AbortError). */
function isStallError(e: unknown): boolean {
  return (
    (e instanceof Error &&
      (e.name === "AbortError" || e.name === "TimeoutError")) ||
    /\baborted\b/i.test(String(e))
  );
}

const BUSY_ELSEWHERE =
  "Another chat is still being answered. Wait for it to finish or stop it there, then send again.";

const STALL_MESSAGE =
  "The model stream stalled and was stopped (no response for a while). Your message was kept — send again to retry. Cloud models can take a bit to start; a retry usually works.";

/**
 * Extract memory facts from a completed user/assistant turn and persist them.
 * Shared by the agent-mode and plain-streaming send paths. `source` only
 * tags the diagnostics line. Fires `onAdded` when at least one new (non-dedup)
 * memory landed.
 */
async function extractAndSaveFacts(
  userText: string,
  responseText: string,
  convId: number,
  mode: "queue" | "direct",
  source: string,
  onAdded: () => void,
  signal?: AbortSignal,
) {
  try {
    const facts = await extractFacts(userText, responseText, convId, signal);
    if (!facts.length) return;
    let added = 0;
    for (const f of facts) {
      try {
        const r = await saveMemory({
          content: f.fact,
          conversationId: convId,
          tags: mode === "queue" ? "auto,pending" : "auto",
          status: mode === "queue" ? "pending" : "active",
        });
        if (!r.deduped) added++;
      } catch (err) {
        logDiag({
          level: "warn",
          source: "memory-extract",
          message: `${source} saveMemory failed for an extracted fact`,
          detail: err,
        });
      }
    }
    if (added > 0) onAdded();
  } catch (err) {
    logDiag({
      level: "warn",
      source: "memory-extract",
      message: `${source} extractFacts pipeline rejected`,
      detail: err,
    });
  }
}

export interface ChatSendConfig {
  status: ServerStatus | null;
  agentMode: boolean;
  agentAvailable: boolean;
  workspaceRoot: string | null;
  convParams: ConversationParams;
  agent: AgentSettings;
  messages: Message[];
  /** Resolves the active conversation, creating one lazily if needed. */
  ensureConversation: () => Promise<Conversation>;
  /** Ref to the currently-displayed conversation — used to gate stale streams. */
  convRef: React.MutableRefObject<Conversation | null>;
  requestConfirmation: (
    toolName: string,
    args: Record<string, unknown>,
    risk: string,
  ) => Promise<ConfirmDecision>;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setStreaming: (v: string | undefined) => void;
  setErr: (v: string | null) => void;
  setRecalled: (v: Memory[]) => void;
  setAgentStatus: (v: AgentStatus) => void;
  setAgentMetrics: (v: AgentMetrics | null) => void;
  onMemoriesChanged?: () => void;
  /** Auto-route each message to the best-fit configured model (plain chat only). */
  routingEnabled?: boolean;
  /** Fires with the routing decision for a message (null = no route taken). */
  onRouted?: (decision: RouteDecision | null) => void;
  /**
   * Ask the user before a send goes to a cloud model they did not pick for
   * this conversation. Resolves true to send. Absent = treated as "no".
   */
  confirmCloudSend?: (req: CloudSendRequest) => Promise<boolean>;
  /** Messages sent to a running agent that it could no longer use. */
  onSteeringUnused?: (text: string) => void;
  /** The reply holds a file the user asked for, but nothing was written; null
   *  clears the note when a new send starts. */
  onUnsavedCode?: (note: UnsavedCode | null) => void;
}

/** What the cloud-send confirmation shows the user. */
export interface CloudSendRequest {
  /** "route": auto-route picked a cloud model for a so-far-local chat.
   *  "local-route-unavailable": a local route matched but cannot run, and the
   *  active model is not known to run on this Mac. */
  reason: "route" | "local-route-unavailable";
  routeLabel: string;
  /** The model the message would go to, and who runs it. */
  model: string;
  provider: string;
  /** Where that model runs, as a verb phrase true for every location. */
  place: string;
  /** Private context that would accompany the message. */
  includes: string[];
}

export interface ChatSend {
  /** Normal send from the composer — optional pasted/attached images. False
   *  when it stopped before the message was saved, so the composer can
   *  restore it. */
  send: (text: string, images?: ChatImage[]) => Promise<boolean | void>;
  /** Regenerate / edit-and-retry resend with an explicit truncated history.
   *  `base` is the stored record of the message being re-sent or edited, and
   *  `images` are the ones it carried. */
  resend: (
    text: string,
    priorHistory: Message[],
    base?: MessageProvenance,
    images?: ChatImage[],
  ) => Promise<void>;
  /** False, with the reason shown, while another chat is being answered: a
   *  send stops the run in progress, which must not happen from a chat that
   *  does not show it. */
  canSend: () => boolean;
  /** The reply streamed so far for this chat, for a window that comes back to
   *  it; undefined when none is streaming. */
  liveReply: (conversationId: number | undefined) => string | undefined;
  /**
   * RESUME: continue an interrupted agent run from its durable checkpoint. The
   * caller (ChatWindow) has already reviewed the checkpoint with the user and
   * clicked "Resume" — this NEVER fires automatically. No new user turn is
   * added; the runner continues the loop from the rehydrated agent turns under
   * the same run_id, and the checkpoint set is closed when the run settles.
   *
   *  - `prompt`      : the original user prompt (recall context only).
   *  - `priorHistory`: the loaded visible conversation messages.
   *  - `runId`/`turns`: the checkpoint's run id + rehydrated agent turns.
   */
  resumeRun: (args: {
    prompt: string;
    priorHistory: Message[];
    runId: string;
    turns: CheckpointTurn[];
  }) => Promise<void>;
  /** Abort the in-flight stream / agent run + any active shell. */
  abort: () => void;
  /**
   * Mid-run steering (item 3): queue a user message to be appended at the next
   * agent turn boundary WITHOUT aborting the run. No-op (returns false) when no
   * agent run is in flight — the composer should fall back to a normal send.
   * Returns true when the message was queued.
   */
  injectSteering: (text: string) => boolean;
}

/**
 * Owns the streaming + agent-dispatch send pipeline extracted from ChatWindow.
 * The returned `send`/`resend`/`abort` callbacks have stable identity (via
 * `useEvent`) yet always observe the latest config, which removes the need for
 * the disabled exhaustive-deps lint on the old `send` useCallback.
 */
export function useChatSend(config: ChatSendConfig): ChatSend {
  const readSettings = useSettingsReader();
  const settingsNow = useSettingsNow();
  const abortRef = useRef<AbortController | null>(null);
  // Per-conversation sticky route id (anti-thrash: bias the classifier toward
  // the route already in use so it doesn't flip models turn-to-turn).
  const stickyRouteRef = useRef<Map<number, string | null>>(new Map());
  // Conversation + cloud target pairs the user already agreed to route to.
  const cloudApprovedRef = useRef<Set<string>>(new Set());
  // Mid-run steering (item 3): user messages queued while an agent run is in
  // flight, drained by the runner at each turn boundary. `agentRunActiveRef`
  // gates the composer affordance — steering only makes sense during an agent
  // run (plain streaming has no turn boundary to inject at).
  const steeringQueueRef = useRef<SteeringMessage[]>([]);
  const agentRunActiveRef = useRef<boolean>(false);
  /** The chat the send in flight belongs to, and its plain reply so far. */
  const runConvRef = useRef<number | null>(null);
  const liveReplyRef = useRef<string | undefined>(undefined);
  const inFlight = () =>
    abortRef.current !== null && !abortRef.current.signal.aborted;
  const canSend = useEvent(() => {
    if (!inFlight()) return true;
    if (runConvRef.current === (config.convRef.current?.id ?? null)) return true;
    config.setErr(BUSY_ELSEWHERE);
    return false;
  });
  const liveReply = useCallback(
    (conversationId: number | undefined) =>
      inFlight() && runConvRef.current === conversationId
        ? liveReplyRef.current
        : undefined,
    [],
  );

  /**
   * Core send: persist the user turn, recall memories, stream the response
   * (agent loop or plain streaming) and persist the assistant turn.
   *
   * `priorHistory`, when supplied, overrides the React closure's `messages` —
   * the regenerate/edit callers have already truncated the message list but
   * those updates aren't visible here via the closure yet. Passing the truth
   * explicitly avoids dup'd user messages and stale-history pollution.
   */
  const runSend = useEvent(
    async (
      text: string,
      images?: ChatImage[],
      priorHistory?: Message[],
      // RESUME: when set, this send CONTINUES an interrupted agent run from its
      // durable checkpoint instead of starting a fresh turn. No new user message
      // is persisted (the original prompt already lives in the visible history);
      // the runner is handed the checkpoint's run_id + rehydrated agent turns,
      // and the set is closed when the run settles. `text` is the original user
      // prompt (used for recall only); `priorHistory` is the loaded visible
      // history. Resume is gated to local backends by the caller.
      resume?: { runId: string; turns: CheckpointTurn[] },
      // Stored record of the message this send re-sends or edits.
      base?: MessageProvenance,
    ): Promise<boolean | void> => {
      const {
        status,
        agentMode,
        agentAvailable,
        workspaceRoot,
        convParams,
        agent,
        messages,
        ensureConversation,
        convRef,
        requestConfirmation,
        setMessages,
        setStreaming,
        setErr,
        setRecalled,
        setAgentStatus,
        setAgentMetrics,
        onMemoriesChanged,
        routingEnabled,
        onRouted,
        confirmCloudSend,
        onUnsavedCode,
        onSteeringUnused,
      } = config;

      if (!status?.running || !status.model) {
        setErr("Start a model first");
        return false;
      }
      // RESUME: a continued run only makes sense in agent mode against an
      // agent-capable backend. The caller gates this too (and to local backends
      // only), but refuse here as a backstop so a resume can never silently fall
      // through to a plain-chat re-prompt of the original message.
      if (resume && !(agentMode && agentAvailable)) {
        setErr(
          "Can't resume this run: turn on Agent mode with an agent-capable backend, then resume.",
        );
        return false;
      }
      if (!canSend()) return false;
      setErr(null);

      let conv: Conversation;
      try {
        conv = await ensureConversation();
      } catch (e) {
        setErr(`Failed to create conversation: ${e}`);
        return false;
      }
      const mode = getMemoryMode();

      // RESUME: continuing an interrupted run does NOT add a new user turn — the
      // original prompt already lives in the visible history (and the durable
      // checkpoint). The base history is exactly the loaded visible messages.
      let baseHistory: Message[];
      if (resume) {
        baseHistory = [...(priorHistory ?? messages)];
        // A prompt saved without a record cannot show what was typed.
        for (let i = baseHistory.length - 1; i >= 0; i--) {
          if (baseHistory[i].role !== "user") continue;
          if (!baseHistory[i].provenance) {
            baseHistory[i] = { ...baseHistory[i], provenance: UNKNOWN_PROVENANCE };
          }
          break;
        }
      } else {
        // What the message holds that the user did not type, kept with it so
        // a resend after a restart is judged the same way.
        const provenance = captureProvenance(text, base);
        const userMsg: Message = {
          _tmpKey: tmpKey(),
          conversation_id: conv.id,
          role: "user",
          content: text,
          images,
          provenance,
        };
        let userId: number;
        try {
          userId = await api.addMessage(
            conv.id,
            "user",
            text,
            null,
            images,
            provenance,
          );
        } catch (e) {
          setErr(`Failed to save message: ${e}`);
          return false;
        }
        userMsg.id = userId;
        baseHistory = [...(priorHistory ?? messages), userMsg];
      }
      const streamConvId = conv.id;
      const isStreamConvActive = () => convRef.current?.id === streamConvId;
      if (isStreamConvActive()) {
        setMessages(baseHistory);
        onUnsavedCode?.(null);
      }

      // Abort any still-streaming send before starting a new one — otherwise the
      // older controller is orphaned and its stream keeps appending tokens.
      // Created here (before recall) so Stop can also cancel memory recall.
      // Cancel any in-flight shell tied to the PREVIOUS controller's signal
      // (each agent loop keys its active-shell entry by its own AbortSignal,
      // so passing the prior signal targets the correct loop's shell).
      const prevSignal = abortRef.current?.signal;
      abortRef.current?.abort();
      // Lazy module: if agent-loop never loaded this session, no shell can be
      // running and the import resolves from cache to a no-op call.
      if (prevSignal)
        void loadAgentLoop().then((m) => m.cancelActiveShell(prevSignal));
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      runConvRef.current = streamConvId;

      // Busy (with Stop) from here on: recall, routing and retrieval can take
      // a while before the first token.
      const asAgent = agentMode && agentAvailable;
      liveReplyRef.current = asAgent ? undefined : "";
      if (isStreamConvActive()) {
        if (asAgent) setAgentStatus("thinking");
        else setStreaming("");
      }
      // Ends a send that leaves before reaching a model. Does nothing to the
      // busy state once a newer send owns it.
      const leaveEarly = () => {
        if (abortRef.current !== ctrl) return;
        abortRef.current = null;
        if (asAgent) setAgentStatus("idle");
        else setStreaming(undefined);
      };

      // ── Concurrent pre-stream work ──
      // Memory recall and route classification are independent network/compute
      // awaits on the pre-first-token critical path; run them CONCURRENTLY and
      // apply their (synchronous) UI side-effects only AFTER both settle. Each
      // promise swallows its own failure (recall → [], routing → null) so one
      // can't sink the other, and the existing abort checks are preserved below.
      const recallP: Promise<Memory[]> =
        mode !== "off"
          ? recall(
              text,
              5,
              { cwd: workspaceRoot, convId: conv.id },
              ctrl.signal,
            ).catch((err) => {
              logDiag({
                level: "warn",
                source: "memory-recall",
                message:
                  "recall() threw — proceeding without recalled memories",
                detail: err,
              });
              return [] as Memory[];
            })
          : Promise.resolve([] as Memory[]);

      const routes =
        routingEnabled && !(agentMode && agentAvailable) ? loadRoutes() : [];
      const routeP =
        routes.length > 0
          ? routeChatMessage(text, routes, {
              status,
              stickyRouteId: stickyRouteRef.current.get(conv.id) ?? null,
              signal: ctrl.signal,
            }).catch((e) => {
              logDiag({
                level: "warn",
                source: "chat-router",
                message: "routing failed; using active model",
                detail: e,
              });
              return null;
            })
          : Promise.resolve(null);

      // Item 2: auto-retrieve indexed RAG corpora for PLAIN chat. Runs on the
      // same concurrent pre-first-token critical path as recall/routing so it
      // adds no serial latency. Behind the per-machine toggle (default off);
      // agent mode already has the `search_project_knowledge` tool, so this is
      // gated to non-agent sends. Failures resolve to [] and never sink the send.
      const ragEnabled =
        getRagContextEnabled() && !(agentMode && agentAvailable);
      const ragP: Promise<Array<RagHit & { corpus: string }>> = ragEnabled
          ? retrieveRagContext(text, 4).catch((err) => {
              logDiag({
                level: "warn",
                source: "rag-context",
                message:
                  "retrieveRagContext threw — proceeding without RAG context",
                detail: err,
              });
              return [];
            })
          : Promise.resolve([]);

      const [recallHits, routeDecision, ragHits] = await Promise.all([
        recallP,
        routeP,
        ragP,
      ]);

      // Recall side-effects
      let recallBlock: string | null = null;
      if (mode !== "off") {
        recallBlock = formatRecallBlock(recallHits);
        if (isStreamConvActive()) setRecalled(recallHits);
        if (recallHits.length > 0) {
          api.touchMemories(recallHits.map((m) => m.id)).catch((err) =>
            logDiag({
              level: "warn",
              source: "memory-recall",
              message: "touchMemories failed — recency scores may be stale",
              detail: err,
            }),
          );
        }
      } else {
        if (isStreamConvActive()) setRecalled([]);
      }

      // ── Multi-model routing (plain chat only in MVP) ──
      // Apply the route decision: maybe swap the model/backend + role for THIS
      // turn. Falls back to the active model on any failure. Agent mode keeps the
      // active model (routing the tool loop is a phased follow-up).
      let effModel: string = status.model;
      let effBackend: string = status.backend ?? "ollama";
      let routePreset: string | null = null;
      // Learn where the models run before deciding what may leave this Mac.
      await resolveModelLocality(status.backend, status.model);
      const activeIsCloud = isCloudModel(status.backend, status.model);
      const activeMayBeLocal = mayRunOnThisMac(status.backend, status.model);
      if (routes.length > 0) {
        const decision = routeDecision;
        if (decision && !ctrl.signal.aborted) {
          // MVP: ollama loads on demand and custom/openrouter are remote, so
          // those swap freely. mlx/native can't hot-swap a model without a
          // preload step (phased), so only honor them when they match the
          // already-active model.
          const loadFree =
            decision.backend === "ollama" ||
            decision.backend === "custom" ||
            decision.backend === "openrouter";
          await resolveModelLocality(decision.backend, decision.model);
          const routeIsCloud = isCloudModel(decision.backend, decision.model);
          let honor = loadFree || decision.model === status.model;
          const sameTarget =
            decision.model === status.model && decision.backend === effBackend;
          if (honor && routeIsCloud && activeMayBeLocal && !sameTarget) {
            // A conversation that may have stayed on this Mac moves to the
            // cloud only after the user agrees, once per conversation and model.
            const key = `${conv.id}\u0000${decision.backend}\u0000${decision.model}`;
            if (!cloudApprovedRef.current.has(key)) {
              const ok =
                (await confirmCloudSend?.({
                  reason: "route",
                  routeLabel: decision.label,
                  model: decision.model,
                  provider: cloudProviderLabel(decision.backend, decision.model),
                  place: modelPlacePhrase(decision.backend, decision.model),
                  includes: cloudIncludes(),
                }).catch(() => false)) ?? false;
              if (ctrl.signal.aborted) return leaveEarly();
              if (ok) cloudApprovedRef.current.add(key);
              else honor = false;
            }
          } else if (!honor && activeIsCloud && !routeIsCloud) {
            // A local route matched but its model is not loaded, and the active
            // model may run off this Mac. Never fall back to it silently.
            const ok =
              (await confirmCloudSend?.({
                reason: "local-route-unavailable",
                routeLabel: decision.label,
                model: status.model,
                provider: cloudProviderLabel(status.backend, status.model),
                place: modelPlacePhrase(status.backend, status.model),
                includes: cloudIncludes(),
              }).catch(() => false)) ?? false;
            if (ctrl.signal.aborted) return leaveEarly();
            if (!ok) {
              if (isStreamConvActive()) {
                onRouted?.(null);
                setErr(
                  `Not sent: this message matched the local route "${decision.label}" (${decision.model}), but that model isn't loaded and the active model ${modelPlacePhrase(status.backend, status.model)}. Load ${decision.model}, then resend.`,
                );
              }
              return leaveEarly();
            }
          }
          if (honor) {
            effModel = decision.model;
            effBackend = decision.backend;
            routePreset = decision.preset;
            // Cap the sticky map (FIFO) so a long session with many
            // conversations can't grow it unbounded.
            if (
              stickyRouteRef.current.size >= 256 &&
              !stickyRouteRef.current.has(conv.id)
            ) {
              const oldest = stickyRouteRef.current.keys().next().value;
              if (oldest !== undefined) stickyRouteRef.current.delete(oldest);
            }
            stickyRouteRef.current.set(conv.id, decision.routeId);
            if (isStreamConvActive()) onRouted?.(decision);
          } else {
            logDiag({
              level: "info",
              source: "chat-router",
              message: `route "${decision.label}" not taken; keeping active model`,
            });
            if (isStreamConvActive()) onRouted?.(null);
          }
        } else if (isStreamConvActive()) {
          onRouted?.(null);
        }
      } else if (isStreamConvActive()) {
        onRouted?.(null);
      }

      // Private context (profile, memories, document excerpts) goes to a cloud
      // target only when the user switched that sharing on.
      const allowCtx = privateContextAllowed(isCloudModel(effBackend, effModel));
      if (!allowCtx.memories) {
        recallBlock = null;
        if (isStreamConvActive()) setRecalled([]);
      }

      // Models on cloud-routed Ollama tags name other models when asked who they
      // are, so a message that asks carries the actual tag (model-identity.ts).
      const systemPreamble: Message[] = [];
      if (asksWhichModel(text)) {
        systemPreamble.push({
          _tmpKey: tmpKey(),
          conversation_id: conv.id,
          role: "system",
          content: identityPrompt(effModel),
        });
      }
      // "About You" profile — the user-authored identity block. Injected here so
      // it reaches both plain chat and agent mode (both consume `historyForApi`).
      // A failed settings read just omits the block; chat proceeds normally.
      //
      try {
        const settings = allowCtx.profile ? await readSettings() : null;
        const profileBlock = settings
          ? formatUserProfile(settings.user_profile)
          : null;
        if (profileBlock) {
          systemPreamble.push({
            _tmpKey: tmpKey(),
            conversation_id: conv.id,
            role: "system",
            content: profileBlock,
          });
        }
      } catch (err) {
        logDiag({
          level: "warn",
          source: "user-profile",
          message:
            "settingsGet() failed — sending without the About You profile",
          detail: err,
        });
      }
      // Per-conversation system prompt — prepended as its own system message so
      // it composes with (rather than replaces) the identity preamble. Unset =
      // no extra message, exactly as before.
      if (convParams.system_prompt) {
        systemPreamble.push({
          _tmpKey: tmpKey(),
          conversation_id: conv.id,
          role: "system",
          content: convParams.system_prompt,
        });
      }
      // Routed Role: inject the chosen route's preset system prompt (persona /
      // output format) so a "Coder" or "Researcher" route actually behaves like
      // one. Composes with the identity + profile blocks above.
      if (routePreset) {
        const preset = loadAllPresets().find((p) => p.id === routePreset);
        if (preset?.systemPromptOverride) {
          systemPreamble.push({
            _tmpKey: tmpKey(),
            conversation_id: conv.id,
            role: "system",
            content: preset.systemPromptOverride,
          });
        }
      }
      // Agent mode brings its own instructions.
      if (systemPreamble.length === 0 && !(agentMode && agentAvailable)) {
        systemPreamble.push({
          _tmpKey: tmpKey(),
          conversation_id: conv.id,
          role: "system",
          content: DEFAULT_PROMPT,
        });
      }
      // Item 2: retrieved RAG context (plain chat only; ragHits is empty when
      // the toggle is off, in agent mode, or no corpus matched).
      const ragBlock = allowCtx.documents
        ? formatRagContextBlock(ragHits)
        : null;
      // Recalled memories and document excerpts are stored or indexed text, so
      // they go out as fenced data in the user's turn, not as system messages.
      const reference = attachReferenceData(
        [...systemPreamble, ...baseHistory],
        [
          recallBlock ? { source: "recalled-memories", text: recallBlock } : null,
          ragBlock ? { source: "indexed-documents", text: ragBlock } : null,
        ],
        conv.id,
        tmpKey,
      );
      const historyForApi: Message[] = reference.messages;

      // Reported as "model doesn't see history across a stop/start"
      // verification log. Records the full message manifest sent to the model
      // on every send so a reviewer can confirm the prior turns are present
      // in the outbound payload (DB-backed; survives backend stop/start since
      // React state in ChatWindow.tsx:130 is keyed on conversation.id, not
      // on `status.running`). Flushed to BOTH the in-memory ring + disk
      // (~/.local-llm-app/diag.log via append_diag_log) so it's recoverable
      // after a process restart.
      const rolesSummary = historyForApi.map((m) => m.role).join(",");
      const manifestLine = `outbound history conv=${conv.id} msgs=${historyForApi.length} roles=[${rolesSummary}] running=${!!status.running} ready=${!!status.ready}`;
      logDiag({ level: "info", source: "chat-send", message: manifestLine });
      try {
        // Wrapped: api.appendDiagLog is absent in some test mocks. Disk
        // write is best-effort — the in-memory ring above is the canonical
        // record.
        void api
          .appendDiagLog?.(`[chat-send] ${manifestLine}`)
          .catch(() => undefined);
      } catch {
        /* swallow — diag write is observational only */
      }

      // Numeric params threaded into the backend request. The system prompt is
      // already injected above, so only the numeric fields go to the clients.
      const chatParams = {
        temperature: convParams.temperature,
        top_p: convParams.top_p,
        max_tokens: convParams.max_tokens,
      };

      // One number for both the prompt budget and, for a model Ollama runs on
      // this Mac, the request's num_ctx: when they differ the daemon silently
      // cuts the head of the prompt.
      const isLocalOllama =
        effBackend === "ollama" && !isOllamaCloudModel(effModel);
      const sendCtx = await runContextTokens(effModel, effBackend);
      const keepAlive =
        (await readSettings().catch(() => null))?.ollama_keep_alive ??
        "30m";

      // Item 1: apply the configured local-inference permit count before either
      // path acquires a slot. Best-effort — a missing/invalid setting leaves the
      // module default (1) in place. Module singleton, so one set per send is
      // enough for both agent + plain-chat paths.
      {
        const permits = (await readSettings().catch(() => null))
          ?.inference_permits;
        if (typeof permits === "number" && Number.isFinite(permits)) {
          inferenceGate.setPermits(permits);
        }
      }

      /* ── Agent mode ── */
      if (agentMode && agentAvailable) {
        if (isStreamConvActive()) setAgentStatus("thinking");
        // Item 3: each run has its own steering queue, so guidance for one can't
        // leak into another. Mark a run in flight so the composer's steering
        // affordance lights up.
        const steering: SteeringMessage[] = [];
        steeringQueueRef.current = steering;
        agentRunActiveRef.current = true;
        // Messages the run took in along the way, and the replies they
        // followed. Saved one after the other, so the chat keeps their order.
        const taken: {
          role: "user" | "assistant";
          text: string;
          id: Promise<number | null>;
        }[] = [];
        const handedOver: SteeringMessage[] = [];
        const savedSteering = new Set<SteeringMessage>();
        const saveTaken = (
          role: "user" | "assistant",
          text: string,
          provenance?: MessageProvenance,
        ) => {
          const before = taken[taken.length - 1]?.id ?? Promise.resolve(null);
          const id = before.then(() =>
            api
              .addMessage(
                conv.id,
                role,
                text,
                role === "assistant" ? status.model : null,
                undefined,
                provenance,
              )
              .catch((err) => {
                logDiag({
                  level: "warn",
                  source: "agent-loop",
                  message: "a message sent to the running agent was not saved",
                  detail: err,
                });
                return null;
              }),
          );
          taken.push({ role, text, id });
        };
        // Wait for those saves and give the messages on screen their ids.
        const settleTaken = async () => {
          if (taken.length === 0) return;
          const ids = await Promise.all(taken.map((t) => t.id));
          if (!isStreamConvActive()) return;
          setMessages((prev) => {
            let next = 0;
            return prev.map((m) => {
              const t = taken[next];
              if (
                !t ||
                m.id != null ||
                m.role !== t.role ||
                m.content !== t.text ||
                m.tool_calls?.length
              )
                return m;
              const id = ids[next++];
              return id == null ? m : { ...m, id };
            });
          });
        };
        // In-flight agent text renders through
        // the same plain-text StreamingMessage path as regular chat. The old
        // design pushed a placeholder Message mutated in place through
        // onUpdate — MessageRow's memo saw identical props every flush, so
        // the bubble FROZE at its first frame while the history memo busted
        // 60×/s for nothing. Now: deltas accumulate here and flush to
        // `setStreaming` once per animation frame (escaped plain text, one
        // markdown parse when the canonical row lands); `onUpdate` is
        // structural-only and retires the bubble in the same flush that
        // lands the message which absorbed its text. Declared outside the
        // try so the finally can tear the bubble down on every exit path.
        let agentAcc = "";
        let accRaf = 0;
        const flushAcc = () => {
          accRaf = 0;
          if (ctrl.signal.aborted) return;
          if (isStreamConvActive()) setStreaming(agentAcc);
        };
        try {
          setAgentMetrics(null);
          // Preset's allowedTools wins when non-empty; otherwise fall back to
          // the manual allowlist. An empty selection in either means all tools.
          let selection: readonly string[] =
            agent.activePreset && agent.activePreset.allowedTools.length > 0
              ? agent.activePreset.allowedTools
              : agent.allowlist;
          let effectiveDryRun = agent.dryRun;
          if (resume) {
            // A resumed run keeps the limits it started with (never wider).
            const merged = mergeResumeSettings(loadRunSettings(resume.runId), {
              allowlist: [...selection],
              dryRun: agent.dryRun,
              workspace: workspaceRoot,
            });
            if (!merged.ok) {
              if (isStreamConvActive()) setErr(merged.reason);
              return;
            }
            selection = merged.allowlist;
            effectiveDryRun = merged.dryRun;
          }
          const effectiveAllowlist = allowlistFromSelection(selection);
          // rAF-coalesce structural onUpdate snapshots (tool results can land
          // in bursts). Latest snapshot wins; the final state is never dropped
          // because the runner emits onUpdate after the loop settles.
          let pendingMsgs: Message[] | null = null;
          let rafHandle = 0;
          const flush = () => {
            rafHandle = 0;
            const snap = pendingMsgs;
            pendingMsgs = null;
            // Code review H4: an in-flight rAF callback can fire AFTER the
            // user aborts and starts the next send, landing a stale
            // pre-abort snapshot on the new conversation's message list.
            // Skip the setMessages if either the conversation has moved or
            // this send's controller was aborted.
            if (ctrl.signal.aborted) return;
            if (snap && isStreamConvActive()) {
              // Drop this send's preamble and the runner's own system notes;
              // keep stored system rows (a continued chat's summary).
              // The user's turn shows their own words, without the attached
              // memories or document excerpts.
              setMessages(
                reference
                  .restore(snap)
                  .filter((m) => m.role !== "system" || m.id != null),
              );
              // Retire the in-flight bubble unless a new iteration already
              // started streaming into the accumulator (cleared synchronously
              // in onUpdate, so non-empty here means fresh text arrived since).
              if (agentAcc === "") {
                if (accRaf) {
                  cancelAnimationFrame(accRaf);
                  accRaf = 0;
                }
                setStreaming(undefined);
              }
            }
          };
          // Item 4A: a stable run id for this interactive agent send. The
          // runner's onCheckpoint fires per iteration with this id so an
          // interrupted long run leaves a durable (invisible) shadow record.
          // RESUME: a continued run REUSES the interrupted run's id so its new
          // checkpoints upsert over the same shadow set (no orphaned duplicate),
          // and closing that id afterwards retires exactly this run.
          const runId = resume ? resume.runId : `run:${crypto.randomUUID()}`;
          if (!resume) {
            saveRunSettings(runId, {
              allowlist: [...selection],
              dryRun: effectiveDryRun,
              presetId: agent.activePreset?.id ?? null,
              presetName: agent.activePreset?.name ?? null,
              workspace: workspaceRoot,
            });
          }
          // Tool output (files, web pages, command output) entering this run
          // makes the final answer untrusted for automatic memory saving.
          const baseToolCount = baseHistory.filter(
            (m) => m.role === "tool",
          ).length;
          let toolOutputSeen = !!resume;
          const agentLoop = await loadAgentLoop();
          const { runAgentLoop } = agentLoop;
          // Single settings snapshot reused below (cached) for the
          // concurrency budget, the turn cap, and the Skills & Tools hub gating
          // (disabled_tools + per-server MCP enable state).
          const cfg = await readSettings().catch(() => null);
          // Item 2: apply the configured global subagent concurrency budget
          // before the run starts. Best-effort — a missing/invalid setting
          // leaves the module default in place.
          {
            const cap = cfg?.max_concurrent_subagents;
            if (typeof cap === "number" && Number.isFinite(cap)) {
              agentLoop.setMaxConcurrentSubagents(cap);
            }
          }
          const runOptions: AgentRunOptions = {
            model: status.model,
            messages: historyForApi,
            requestText: text,
            conversationId: conv.id,
            // Named on this run's approvals and questions.
            origin: { kind: "chat", label: conv.title },
            // RESUME: hand the runner the interrupted run's rehydrated agent
            // turns so it continues from where it left off (past tool calls are
            // reconstructed as history only, never re-executed). Absent for a
            // normal send.
            ...(resume ? { resumeFromTurns: resume.turns } : {}),
            workspaceRoot,
            // Agent turn-budget override from settings (raise for long
            // multi-file builds); undefined → runner default.
            maxIterations: cfg?.agent_max_iterations ?? undefined,
            // Skills & Tools hub gating (settings-driven). Both default to
            // "nothing gated" = today's behavior when the keys are absent.
            disabledTools: cfg?.disabled_tools ?? [],
            mcpServerConfigs: cfg?.mcp_servers ?? [],
            computerUseEnabled: cfg?.computer_use_enabled ?? false,
            savedApiNames: (cfg?.saved_apis ?? []).map((a) => a.name),
            // Resolved agent backend. Routing is disabled in agent mode, so the
            // active `status.backend` is the target. mlx/native/custom/openrouter
            // pass through; anything else (incl. plain ollama + `:cloud`) is the
            // ollama agent path. For custom, `status.model` carries the backend
            // id; for openrouter, the catalogue model — the same convention the
            // agent-chat dispatch expects.
            backend: resolveAgentBackend(status.backend),
            serverStatus: status,
            contextTokens: sendCtx,
            keepAlive,
            params: chatParams,
            systemPromptOverride: agent.activePreset?.systemPromptOverride,
            toolAllowlist: effectiveAllowlist,
            approveAllShell: agent.approveAllShell,
            approveAllWrite: agent.approveAllWrite,
            fullAccess: () =>
              fullAccessOn(settingsNow()?.agent_full_access, workspaceRoot),
            dryRun: effectiveDryRun,
            // Interactive chat is the one caller that offers imported skills
            // and the one that adds pinned skills' full text.
            injectSkills: true,
            pinnedSkills: true,
            approvedShellPrefixes: agent.approvedShellPrefixes,
            onApproveShellPrefix: (p) => {
              agent.setApprovedShellPrefixes((prev) =>
                prev.includes(p) ? prev : [...prev, p],
              );
            },
            onUpdate: (msgs) => {
              if (
                !toolOutputSeen &&
                msgs.filter((m) => m.role === "tool").length > baseToolCount
              ) {
                toolOutputSeen = true;
              }
              if (!isStreamConvActive()) return;
              // The canonical message landing here absorbed any streamed
              // prelude — clear the accumulator synchronously so a delta from
              // the NEXT iteration arriving before the rAF flush can't splice
              // old text in front of it.
              agentAcc = "";
              pendingMsgs = msgs;
              if (!rafHandle) rafHandle = requestAnimationFrame(flush);
            },
            onAssistantDelta: (d) => {
              agentAcc += d;
              if (!accRaf) accRaf = requestAnimationFrame(flushAcc);
            },
            onStreamReset: () => {
              // Transport retry — the half-streamed attempt's text is being
              // re-sent from scratch; drop it immediately (retries are rare,
              // no need to coalesce the reset).
              agentAcc = "";
              if (!ctrl.signal.aborted && isStreamConvActive())
                setStreaming("");
            },
            // Item 3: hand the runner any user messages queued mid-run. Drained
            // (splice to empty) so each is appended exactly once at the next
            // turn boundary. Returns [] when nothing is queued — a no-op turn.
            drainSteeringMessages: (reply) => {
              const items = steering.splice(0);
              if (items.length > 0 && reply?.trim()) saveTaken("assistant", reply);
              for (const item of items) {
                handedOver.push(item);
                if (savedSteering.has(item)) continue;
                savedSteering.add(item);
                if (typeof item === "string") saveTaken("user", item);
                else saveTaken("user", item.text, item.provenance);
              }
              return items;
            },
            onStatusChange: (s) => {
              if (isStreamConvActive()) setAgentStatus(s);
            },
            onCheckpoint: (turns) => {
              // Durable shadow record (item 4A). Best-effort + fire-and-forget:
              // a checkpoint IPC failure must never interrupt the live run.
              // Capture conv.id (not the live ref) so a mid-run conversation
              // switch still checkpoints under the originating conversation.
              api.agentRunCheckpoint(runId, conv.id, turns).catch((err) =>
                logDiag({
                  level: "warn",
                  source: "agent-loop",
                  message:
                    "agentRunCheckpoint failed — run state not durably saved this iteration",
                  detail: err,
                }),
              );
            },
            requestConfirmation,
            signal: ctrl.signal,
          };
          // Item 4: cold-model stall self-heal. A brand-new user's FIRST send
          // against a not-yet-loaded model often stalls during the cold load —
          // the runner's idle watchdog throws an AbortError (WKWebView masks the
          // reason) even though the USER never pressed Stop. Instead of
          // dead-ending on the cryptic stall error, auto-retry ONCE: show a
          // "warming up the model…" inline state, then re-run. The second
          // attempt usually succeeds because the model has finished loading by
          // then. Bounded to a single auto-retry so a genuinely-dead backend
          // still surfaces the error rather than looping. A user Stop
          // (ctrl.signal.aborted) is never retried.
          // Once the model has answered, a stall is not a cold start, and
          // starting over would repeat steps the run already carried out.
          const isColdStartStall = (e: unknown): boolean =>
            !ctrl.signal.aborted && !modelAnswered && isStallError(e);
          let finalText: string | null;
          let mayHaveWritten = false;
          let modelAnswered = false;
          let replyCut = false;
          runOptions.onMetrics = (m) => {
            modelAnswered = true;
            mayHaveWritten = m.mayHaveWritten === true;
            if (isStreamConvActive()) setAgentMetrics(m);
          };
          runOptions.onReplyCut = () => {
            replyCut = true;
          };
          let coldRetryUsed = false;
          for (;;) {
            try {
              finalText = await runAgentLoop(runOptions);
              break;
            } catch (runErr) {
              if (coldRetryUsed || !isColdStartStall(runErr)) throw runErr;
              coldRetryUsed = true;
              // The retry starts over, so it needs these messages again.
              steering.unshift(...handedOver.splice(0));
              // Surface a transient "warming up" state instead of the error,
              // discard any half-streamed text from the stalled attempt, then
              // loop once more.
              agentAcc = "";
              if (accRaf) {
                cancelAnimationFrame(accRaf);
                accRaf = 0;
              }
              if (isStreamConvActive()) {
                setStreaming(undefined);
                setAgentStatus("thinking");
                setErr(
                  "Warming up the model… (first response can take a moment on a cold start) — retrying automatically.",
                );
              }
              logDiag({
                level: "info",
                source: "agent-loop",
                message:
                  "cold-start stall detected — auto-retrying the agent run once",
              });
            }
          }
          // The warming-up notice (if shown) is transient — clear it once the
          // retry produces a result so it doesn't linger as a stale banner.
          if (coldRetryUsed && isStreamConvActive()) setErr(null);
          // RESUME: the loop RETURNED (didn't throw) → it reached a terminal
          // state (final answer, turn cap, or circuit-breaker). Close this run's
          // checkpoint set so it is never re-offered for resume. A user Stop
          // (ctrl.signal.aborted) is the ONE case we keep OPEN — the run was
          // interrupted and the user may want to resume it. A thrown error skips
          // this line entirely (handled in catch) and stays open + resumable.
          // Fire-and-forget + best-effort: a close IPC failure must not affect
          // the completed run.
          if (!ctrl.signal.aborted) {
            void api.agentRunClose(runId, conv.id).catch((err) =>
              logDiag({
                level: "warn",
                source: "agent-loop",
                message:
                  "agentRunClose failed — finished run may still be offered for resume",
                detail: err,
              }),
            );
          }
          // Flush any pending rAF snapshot so the final state lands before we
          // persist the assistant turn below.
          if (rafHandle) {
            cancelAnimationFrame(rafHandle);
            flush();
          }
          await settleTaken();

          if (finalText != null && isStreamConvActive()) {
            if (replyCut)
              setErr(
                "The reply was cut off at the length limit. Ask for a smaller piece, or raise Max tokens in this chat's parameters.",
              );
            if (!mayHaveWritten)
              onUnsavedCode?.(
                unsavedCodeNote({
                  reply: finalText,
                  userText: text,
                  mode: "agent",
                }),
              );
          }

          if (finalText != null) {
            // Whether this turn's context held tool output, attached files or
            // images. Saved with the reply, so the chat is judged the same way
            // after it is reopened.
            const external = turnHasExternalContent({
              text,
              history: baseHistory,
              images,
              toolOutputSeen,
            });
            const record = replyProvenance(external);
            // Persist final assistant response to DB and assign id to message in
            // state. Strictly gate BOTH the persistence-driven setMessages AND
            // the addMessage-result handling on isStreamConvActive(): if the
            // user navigated to a different conversation mid-run, the message
            // must still be saved to the DB under the original conversation_id
            // but must NOT appear in the now-active conversation's UI buffer.
            if (!isStreamConvActive()) {
              // Fire-and-forget DB persistence under the original conv id.
              api
                .addMessage(conv.id, "assistant", finalText, status.model, null, record)
                .catch((err) =>
                  logDiag({
                    level: "warn",
                    source: "agent-loop",
                    message: "background addMessage (stale conv) failed",
                    detail: err,
                  }),
                );
            } else {
              try {
                const id = await api.addMessage(
                  conv.id,
                  "assistant",
                  finalText,
                  status.model,
                  null,
                  record,
                );
                if (isStreamConvActive()) {
                  setMessages((prev) => {
                    const last = prev[prev.length - 1];
                    if (last && !last.id && last._tmpKey) {
                      return [...prev.slice(0, -1), { ...last, id, provenance: record }];
                    }
                    return prev;
                  });
                }
              } catch (e) {
                if (isStreamConvActive())
                  setErr(`Failed to save response: ${e}`);
              }
            }

            if (mode === "queue" || mode === "direct") {
              // Facts drawn from a turn whose context held tool output,
              // attached files or images wait for approval even in Auto mode.
              void extractAndSaveFacts(
                text,
                finalText,
                conv.id,
                external ? "queue" : mode,
                "agent-mode",
                () => onMemoriesChanged?.(),
                ctrl.signal,
              );
            }
          } else if (ctrl.signal.aborted && abortRef.current === ctrl) {
            // Stopped by the user (not replaced by a newer send): keep what was
            // written so far, as plain chat does. Without a reply the next turn
            // would also carry this question again, still unanswered.
            const partial = agentAcc;
            const stopped: Message = {
              _tmpKey: tmpKey(),
              conversation_id: conv.id,
              role: "assistant",
              content: partial
                ? `${partial}\n\n[stopped]`
                : "[stopped before response]",
              model: status.model,
            };
            try {
              stopped.id = await api.addMessage(
                conv.id,
                "assistant",
                partial || stopped.content,
                status.model,
              );
            } catch (err) {
              logDiag({
                level: "warn",
                source: "agent-loop",
                message: "a stopped reply could not be saved",
                detail: err,
              });
            }
            if (isStreamConvActive()) setMessages((m) => [...m, stopped]);
          }
        } catch (e) {
          if (!ctrl.signal.aborted && isStreamConvActive()) {
            logDiag({
              level: "error",
              source: "agent-loop",
              message: "agent run failed",
              detail: e,
            });
            // The user's own controller did NOT abort (checked above), yet we
            // caught an abort — that means an INNER watchdog fired: the model
            // stream stalled (no bytes for the idle window) or never started in
            // the connect window. WKWebView masks our timeout reason as the
            // generic "AbortError: Fetch is aborted", so detect it by name and
            // show an actionable message instead of the cryptic abort.
            setErr(
              isStallError(e)
                ? STALL_MESSAGE
                : `Agent run failed: ${e}. Your message was kept — send again to retry.`,
            );
          }
        } finally {
          // Item 3 (steering): this run is no longer in flight. Only clear the
          // active flag when THIS send's controller is the live one — a second
          // send that already installed its own controller (and its own queue)
          // must keep steering enabled.
          if (abortRef.current === ctrl) agentRunActiveRef.current = false;
          // The run ended before it could use these: the user gets them back.
          const unused = steering.splice(0);
          if (unused.length > 0) {
            if (isStreamConvActive()) {
              onSteeringUnused?.(
                unused
                  .map((s) => (typeof s === "string" ? s : s.text))
                  .join("\n\n"),
              );
            } else {
              // Another chat is open; keep them in the chat they belong to.
              for (const s of unused) {
                if (savedSteering.has(s)) continue;
                if (typeof s === "string") saveTaken("user", s);
                else saveTaken("user", s.text, s.provenance);
              }
            }
          }
          // Tear down the in-flight bubble on every exit path (done / error /
          // abort) — same gating as the plain-stream path's cleanup.
          if (accRaf) {
            cancelAnimationFrame(accRaf);
            accRaf = 0;
          }
          // Only null out if this send's
          // controller is still the active one. Otherwise a second send
          // that already installed its own controller would lose its Stop
          // affordance — the first send's finally would wipe the second's
          // abortRef and the next Stop click would be a no-op.
          if (abortRef.current === ctrl) {
            abortRef.current = null;
            setStreaming(undefined);
            // `agentStatus` is ChatWindow-global, not per-conversation. Gating
            // this reset on isStreamConvActive() would strand it on
            // "thinking"/"tool" forever if the user switched conversations mid
            // run — freezing the composer (isWorking) on the now-displayed chat.
            // Always clear when THIS send's controller is the one tearing down.
            setAgentStatus("idle");
          }
        }
        return;
      }

      /* ── Regular streaming mode ── */
      // Accumulate tokens in a buffer (O(1) push) and only materialize the full
      // string once per animation frame on flush — avoids growing/flattening a
      // string on every token at 100+ tok/s. `acc` holds the flushed-so-far text.
      let acc = "";
      const streamT0 = performance.now();
      let firstDeltaAt: number | null = null;
      let finalUsage: import("../lib/mlx-client").ReplyUsage | undefined;
      const pending: string[] = [];
      let accLen = 0;
      let aborted = false;
      let replyEnded = false;
      let truncatedAtCap = false;
      const ACC_MAX = 262_144;
      // Coalesce streaming updates to one per animation frame. At 100+ tok/s
      // a setState per chunk thrashes the renderer; rAF caps it to ~60 Hz.
      let scheduled = 0;
      const flushStreaming = () => {
        scheduled = 0;
        if (pending.length) {
          acc += pending.join("");
          pending.length = 0;
        }
        if (abortRef.current !== ctrl) return;
        liveReplyRef.current = acc;
        if (isStreamConvActive()) setStreaming(acc);
      };
      // The plain path used to ship the ENTIRE
      // history every send — unbounded growth, with pasted images re-inlined
      // as base64 forever (~1.5 MB each, every send, on the loopback path).
      // Two-step fit, mirroring what the agent path already does per
      // iteration: (1) strip images from all but the two most recent
      // image-carrying user turns — the token estimator can't see base64
      // weight, so images must be handled before budgeting; (2) run
      // applyContextBudget so a long chat collapses old turns instead of
      // having the backend silently truncate the prompt head. Operates on
      // copies; the displayed/persisted history is never touched.
      let plainHistory: Message[] = historyForApi;
      {
        let imageTurnsKept = 0;
        let stripped: Message[] | null = null;
        for (let i = plainHistory.length - 1; i >= 0; i--) {
          const m = plainHistory[i];
          if (m.role !== "user" || !m.images?.length) continue;
          if (imageTurnsKept < 2) {
            imageTurnsKept++;
            continue;
          }
          if (!stripped) stripped = plainHistory.slice();
          const { images: _dropped, ...withoutImages } = m;
          stripped[i] = withoutImages;
        }
        if (stripped) plainHistory = stripped;
        const budgeted = applyContextBudget(plainHistory, {
          model: effModel,
          contextTokens: sendCtx,
        });
        if (budgeted.trimmed) {
          logDiag({
            level: "info",
            source: "chat-send",
            message:
              `Context budget applied (plain chat): ${budgeted.estimatedBefore} → ` +
              `${budgeted.estimatedAfter} est. tokens (budget ${budgeted.budget})`,
          });
        }
        plainHistory = budgeted.messages;
      }
      // Item 1: gate local plain-chat inference through the global semaphore so
      // it shares the budget with agent-mode + subagent inference. Cloud routes
      // (openrouter / custom / :cloud) bypass. The permit spans the WHOLE stream
      // (acquire here, release in the finally below) — releasing only once the
      // stream is fully consumed or aborted, so a slow local decode holds the
      // device exclusively for its duration.
      const bypassPlainGate = shouldBypassInferenceGate(effModel, effBackend);
      let plainPermitHeld = false;
      if (!bypassPlainGate) {
        try {
          await inferenceGate.acquire(ctrl.signal);
          plainPermitHeld = true;
        } catch {
          // Aborted while queued — treat as a normal user abort and skip the
          // stream entirely (no permit was acquired, nothing to release).
          aborted = true;
        }
      }
      try {
        if (!bypassPlainGate && !plainPermitHeld) {
          // Acquisition was aborted above — don't open a stream.
          throw new DOMException("aborted", "AbortError");
        }
        // Earlier agent tool results go out fenced, and role tokens inert in
        // every message, as on the agent path. The shown history is unchanged.
        // Loaded on demand: the agent layer stays out of the boot chunk.
        plainHistory = (await import("../lib/agent-loop/wire-messages")).wireHistory(
          plainHistory,
        );
        // Stopped or replaced while getting here: send nothing. A custom
        // backend cannot cancel a request it has not registered yet.
        if (ctrl.signal.aborted)
          throw new DOMException("aborted", "AbortError");
        // Backend dispatch. `custom` routes to a user-configured
        // OpenAI-compatible cloud endpoint; `status.model` carries the
        // CustomBackend id (the picker encodes it there for custom
        // selections). `native` is in-process mistralrs; everything else
        // is the MLX/Ollama OpenAI-compat loopback path.
        // Effective target for this turn — equals the active model unless the
        // router swapped it above. For ollama/mlx we pass a cloned status with
        // the effective model (ollama loads it on demand).
        const effStatus = targetStatus(status, effBackend, effModel);
        const stream =
          effBackend === "openrouter"
            ? // OpenRouter built-in: one backend id, effModel is the
              // picked catalogue model (passed as the per-call override).
              streamCustomChat("openrouter", plainHistory, {
                model: effModel,
                signal: ctrl.signal,
                temperature: chatParams.temperature ?? undefined,
                top_p: chatParams.top_p ?? undefined,
                maxTokens: chatParams.max_tokens ?? undefined,
              })
            : effBackend === "custom"
              ? streamCustomChat(effModel, plainHistory, {
                  signal: ctrl.signal,
                  temperature: chatParams.temperature ?? undefined,
                  top_p: chatParams.top_p ?? undefined,
                  maxTokens: chatParams.max_tokens ?? undefined,
                })
              : effBackend === "native"
                ? streamNativeChat(plainHistory, {
                    signal: ctrl.signal,
                    temperature: chatParams.temperature ?? undefined,
                    top_p: chatParams.top_p ?? undefined,
                    maxTokens: chatParams.max_tokens ?? undefined,
                  })
                : isLocalOllama
                  ? // Native /api/chat: the only Ollama endpoint that honors
                    // num_ctx (O2) — /v1 ignores it and the daemon default
                    // silently head-truncates long prompts.
                    streamOllamaPlain(
                      effStatus.host,
                      effStatus.port,
                      effModel,
                      plainHistory,
                      {
                        signal: ctrl.signal,
                        temperature: chatParams.temperature ?? undefined,
                        topP: chatParams.top_p ?? undefined,
                        maxTokens: chatParams.max_tokens ?? undefined,
                        numCtx: sendCtx,
                        keepAlive,
                        askPerson: true,
                      },
                    )
                  : streamChat(effStatus, plainHistory, {
                      signal: ctrl.signal,
                      temperature: chatParams.temperature ?? undefined,
                      topP: chatParams.top_p ?? undefined,
                      maxTokens: chatParams.max_tokens ?? undefined,
                      askPerson: true,
                    });
        for await (const chunk of stream) {
          if (chunk.done) {
            // /api/chat's done-frame carries exact token counts + decode
            // timings — the honest numbers for the perf footer + ledger.
            finalUsage =
              "usage" in chunk
                ? (chunk as import("../lib/mlx-client").ChatChunk).usage
                : undefined;
            break;
          }
          if (firstDeltaAt == null && chunk.delta) {
            firstDeltaAt = performance.now();
          }
          pending.push(chunk.delta);
          accLen += chunk.delta.length;
          if (accLen > ACC_MAX) {
            // Code review L2: previously truncated silently — surface it in
            // diagnostics so a user investigating a clipped reply has a
            // breadcrumb. The user-visible UI still gets the truncated
            // response; this is a developer / support hint.
            logDiag({
              level: "warn",
              source: "chat-send",
              message: `streaming response hit ACC_MAX (${ACC_MAX} bytes) — truncated`,
              detail: { backend: status.backend, model: status.model },
            });
            truncatedAtCap = true;
            ctrl.abort();
            break;
          }
          if (!scheduled) scheduled = requestAnimationFrame(flushStreaming);
        }
        replyEnded = true;
      } catch (e) {
        if (ctrl.signal.aborted) {
          aborted = true;
        } else if (isStreamConvActive()) {
          logDiag({
            level: "error",
            source: "chat-stream",
            message: "streaming chat failed",
            detail: e,
          });
          setErr(
            isStallError(e)
              ? STALL_MESSAGE
              : `The model stopped responding: ${e}. Send again to retry.`,
          );
        }
      } finally {
        // Item 1: release the inference permit once the stream is fully
        // consumed/aborted (every exit path lands here). Guarded so a bypassed
        // (cloud) route or an aborted-while-queued acquire never over-releases.
        if (plainPermitHeld) {
          inferenceGate.release();
          plainPermitHeld = false;
        }
        // Drain any tokens that arrived since the last frame flush so `acc` is
        // the complete reply for persistence below (the loop can break on `done`
        // with pending tokens unflushed).
        if (pending.length) {
          acc += pending.join("");
          pending.length = 0;
        }
        if (scheduled) cancelAnimationFrame(scheduled);
        // Only null out if this send's controller is still active. Same race as the agent-path
        // finally above; second send's controller must survive the first's
        // teardown.
        // Some clients end a stopped stream normally instead of throwing.
        if (ctrl.signal.aborted) aborted = true;
        // No need to flush the final acc here — the assistant message gets
        // appended to `messages` below from `acc`, which renders the final
        // text via the normal MessageRow path. Clearing streaming hides the
        // cursor bubble, also when another chat is open by now; a send that
        // replaced this one keeps its own.
        if (abortRef.current === ctrl) {
          abortRef.current = null;
          setStreaming(undefined);
        }
      }

      const sameConv = isStreamConvActive;
      // Whether this turn's context held attached files, images, document
      // excerpts or tool output. Saved with the reply, so the chat is judged
      // the same way after it is reopened.
      const external = turnHasExternalContent({
        text,
        history: baseHistory,
        images,
        ragUsed: ragBlock != null,
      });
      const record = replyProvenance(external);

      if (acc) {
        // Persist `acc` cleanly to the DB — never with a UI-only suffix like
        // "[stopped]". On reload + regen/edit, history sent to the model must
        // be the raw assistant text, not editorial markers. The suffix is
        // applied to the in-memory message we render (displayContent) so the
        // user still sees that the stream was interrupted.
        const displayContent = aborted
          ? acc +
            (truncatedAtCap
              ? "\n\n[Response truncated at the 256 KB limit — send a follow-up to continue.]"
              : "\n\n[stopped]")
          : acc;
        const asst: Message = {
          _tmpKey: tmpKey(),
          conversation_id: conv.id,
          role: "assistant",
          content: displayContent,
          model: effModel,
          provenance: record,
        };
        // Strict same-conv gate: if the user switched conversations mid-stream
        // the assistant turn STILL gets persisted under its original
        // conversation_id, but it must not be appended to the now-active
        // conversation's UI buffer. We persist fire-and-forget in that case.
        if (!sameConv()) {
          api.addMessage(conv.id, "assistant", acc, effModel, null, record).catch((err) =>
            logDiag({
              level: "warn",
              source: "chat-stream",
              message: "background addMessage (stale conv) failed",
              detail: err,
            }),
          );
        } else {
          try {
            const id = await api.addMessage(
              conv.id,
              "assistant",
              acc,
              effModel,
              null,
              record,
            );
            asst.id = id;
            // Per-reply perf stat: footer renders from the volatile
            // store; the durable per-model ledger row is fire-and-forget.
            const stat = buildReplyStat(
              effModel,
              streamT0,
              firstDeltaAt,
              performance.now(),
              finalUsage,
              acc.length,
            );
            setReplyStat(id, stat);
            if (stat.tokPerSec != null) {
              void api
                .modelPerfRecord({
                  model: effModel,
                  backend: effBackend,
                  ttft_ms: stat.ttftMs,
                  tok_per_sec: stat.tokPerSec,
                  completion_tokens: stat.completionTokens ?? 0,
                  cold_load: stat.coldLoad,
                })
                .catch(() => {});
            }
          } catch (e) {
            if (sameConv()) setErr(`Failed to save response: ${e}`);
          }
          if (sameConv()) setMessages((m) => [...m, asst]);
          if (sameConv() && !aborted)
            onUnsavedCode?.(
              unsavedCodeNote({
                reply: acc,
                userText: text,
                mode: agentAvailable ? "agent-off" : "agent-unavailable",
              }),
            );
        }

        if (mode === "queue" || mode === "direct") {
          // Facts from a turn that carried attached files, images, document
          // excerpts or tool output wait for approval even in Auto mode.
          void extractAndSaveFacts(
            text,
            acc,
            conv.id,
            external ? "queue" : mode,
            "chat",
            () => onMemoriesChanged?.(),
            ctrl.signal,
          );
        }
      } else if (aborted) {
        const tombstone: Message = {
          _tmpKey: tmpKey(),
          conversation_id: conv.id,
          role: "assistant",
          content: "[stopped before response]",
          model: effModel,
          provenance: record,
        };
        if (!sameConv()) {
          api
            .addMessage(conv.id, "assistant", tombstone.content, effModel, null, record)
            .catch((err) =>
              logDiag({
                level: "warn",
                source: "chat-window",
                message: "background addMessage tombstone (stale conv) failed",
                detail: err,
              }),
            );
        } else {
          try {
            const id = await api.addMessage(
              conv.id,
              "assistant",
              tombstone.content,
              effModel,
              null,
              record,
            );
            tombstone.id = id;
          } catch (err) {
            logDiag({
              level: "warn",
              source: "chat-window",
              message:
                "failed to persist abort tombstone — message stays unsaved",
              detail: err,
            });
          }
          if (sameConv()) setMessages((m) => [...m, tombstone]);
        }
      } else if (replyEnded && sameConv()) {
        setErr(
          "The model sent back an empty reply. Your message was kept — send again to retry.",
        );
      }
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
  const abort = useCallback(() => {
    // Key cancelActiveShell by the current loop's AbortSignal so we cancel
    // THIS loop's shell, not whichever happened to be set last in a
    // module-singleton (the old race-prone behaviour).
    const sig = abortRef.current?.signal ?? null;
    void loadAgentLoop().then((m) => m.cancelActiveShell(sig));
    abortRef.current?.abort();
  }, []);
  // Item 3: queue a steering message for the in-flight agent run. Refuses (false)
  // when no agent run is active so the caller can fall back to a normal send.
  const injectSteering = useEvent((text: string): boolean => {
    if (!agentRunActiveRef.current || !canSend()) return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    steeringQueueRef.current.push({
      text: trimmed,
      provenance: captureProvenance(trimmed),
    });
    return true;
  });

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
