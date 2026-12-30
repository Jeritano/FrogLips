import type {
  AgentMetrics,
  AgentStatus,
  ConfirmDecision,
} from "../../lib/agent-loop";
import type { RouteDecision } from "../../lib/chat-router";
import type { CheckpointTurn } from "../../lib/tauri-api";
import type { UnsavedCode } from "../../lib/unsaved-code";
import type {
  ChatImage,
  Conversation,
  ConversationParams,
  Memory,
  Message,
  MessageProvenance,
  ServerStatus,
} from "../../types";
import type { AgentSettings } from "../useAgentSettings";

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
   * Continue an interrupted agent run from its durable checkpoint. The caller
   * (ChatWindow) has already reviewed the checkpoint with the user and clicked
   * "Resume" — this NEVER fires automatically. No new user turn is added; the
   * runner continues the loop from the rehydrated agent turns under the same
   * run_id, and the checkpoint set is closed when the run settles.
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
   * Queue a user message to be appended at the next agent turn boundary
   * WITHOUT aborting the run. No-op (returns false) when no agent run is in
   * flight — the composer should fall back to a normal send. Returns true when
   * the message was queued.
   */
  injectSteering: (text: string) => boolean;
}

/** A server that is running a model. */
export type ActiveServer = ServerStatus & { model: string };

/** The interrupted agent run a send continues. */
export interface ResumedRun {
  runId: string;
  turns: CheckpointTurn[];
}

/** One send, from the moment its message is saved until its reply is. */
export interface CurrentSend {
  text: string;
  images?: ChatImage[];
  conv: Conversation;
  /** The chat up to and including the message being answered. */
  baseHistory: Message[];
  /** The server and model that were active when it was sent. */
  status: ActiveServer;
  /** Aborted when the user stops this send or a newer one replaces it. */
  ctrl: AbortController;
  /** Its chat is the one on screen. Every write to the screen asks this first:
   *  the user may have opened another chat by then. */
  isShown: () => boolean;
  /** No newer send has replaced it. */
  isLatest: () => boolean;
  /** Keep the reply so far, for a window that comes back to its chat. */
  setLiveReply: (text: string) => void;
  /** It no longer runs. False when a newer send has replaced it: the busy
   *  state on screen is that one's then. */
  finish: () => boolean;
}

/** Numbers of the chat's own parameters that go to the backend. */
export type ChatNumbers = Pick<
  ConversationParams,
  "temperature" | "top_p" | "max_tokens"
>;
