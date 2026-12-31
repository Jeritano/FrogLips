import type {
  CuInputApp,
  McpServerConfig,
  Message,
  MessageProvenance,
  ProjectPolicy,
  ServerStatus,
} from "../../types";
import type { CheckpointTurn, KillTarget } from "../tauri-api";
import type { EgressPolicy, EgressState, EgressTarget } from "./egress";
import type { StopReason } from "./full-access";
import type { RunTasks } from "./run-tasks";
import type { ScratchpadRun } from "../workflow/scratchpad";

/** A message the user sent to a running agent, with what it held that the
 *  user did not type. */
export type SteeringMessage =
  | string
  | { text: string; provenance?: MessageProvenance };

export type AgentStatus = "idle" | "thinking" | "tool" | "done" | "error";

/**
 * Risk classification for a tool call. These are the exact strings the Rust
 * classifiers (`classify_shell_risk`, `classify_applescript_risk`,
 * `classify_http_risk`) and `classifyToolRisk` can produce.
 */
export type Risk =
  | "normal"
  | "destructive"
  | "pipe-from-network"
  | "privileged";

/**
 * Shape of a parsed tool-result body. Tools speak a JSON-over-string
 * protocol: every result is a JSON string that deserialises to either a
 * success or a structured failure. `ToolResultFail` carries the optional
 * `kind`/`dry_run`/`blocked_by_safety` fields the runner sniffs for.
 */
export interface ToolResultOk {
  ok: true;
  dry_run?: boolean;
  [k: string]: unknown;
}
export interface ToolResultFail {
  ok: false;
  kind?: string;
  message?: string;
  dry_run?: boolean;
  blocked_by_safety?: string;
  [k: string]: unknown;
}
export type ToolResult = ToolResultOk | ToolResultFail;

/** Backends the agent loop can run a tool-calling chat against.
 *  - `ollama | mlx | native` — local / in-process.
 *  - `custom | openrouter`    — OpenAI-compatible cloud endpoints, routed
 *    through Rust (`custom_chat_stream` / `custom_chat_stream_tools`). For
 *    `custom`, `model` carries the `CustomBackend.id`; for `openrouter`, `model`
 *    is the catalogue model id (the per-call override). Both run un-gated by the
 *    local-inference semaphore (see `shouldBypassInferenceGate`). */
export type AgentBackend =
  | "ollama"
  | "mlx"
  | "native"
  | "custom"
  | "openrouter";

/** Per-tool execution stats. Was previously only
 *  recorded as a total, so a chatty `web_fetch` dominating the run was
 *  invisible. Populated by the agent loop; exposed via AgentMetrics. */
export interface ToolStat {
  count: number;
  totalMs: number;
  errors: number;
}

export interface AgentMetrics {
  iterations: number;
  toolCalls: number;
  totalToolMs: number;
  totalLlmMs: number;
  retries: number;
  promptTokens: number;
  completionTokens: number;
  /** Per-tool breakdown. Tool name → stats. */
  toolStats?: Record<string, ToolStat>;
  /** A tool other than a read-only one succeeded, so files may have changed. */
  mayHaveWritten?: boolean;
}

export interface ConfirmDecision {
  approve: boolean;
  remember?: boolean;
  /**
   * Per-run "trust this task" (item 5). When the user ticks "Allow all
   * remaining actions for this task" at a confirmation modal and approves, the
   * runner auto-approves this run's REMAINING allowlisted, normal-risk tool
   * calls without re-prompting — killing confirm-fatigue on a multi-step task.
   * It is RUN-SCOPED only (never persisted across runs) and NEVER covers
   * irreversible tools (delete_path / kill_process / agent_undo), non-normal
   * risk, shell commands that run project code, or requests to a site the user
   * did not name, which always re-confirm. Ignored unless `approve` is also
   * true.
   */
  trustRun?: boolean;
  /**
   * "Allow this site for this run": later requests to the site shown in this
   * confirmation need no further approval until the run ends.
   */
  allowHost?: boolean;
  /**
   * Optional reason tag — distinguishes an explicit user click from an
   * abort-driven synthetic deny or a deny-all default. Recorded in the
   * agent audit log so a reviewer can tell the difference between "the
   * human said no" and "the run was cancelled before the gate fired".
   *   - "user_allow"        : human clicked Allow
   *   - "user_deny"         : human clicked Deny
   *   - "aborted"           : run-level abort fired while the modal was open
   *                           OR before the gate had a chance to render
   *   - "unattended_denied" : default deny-all gate fired (no UI involved)
   *   - "needs_person"      : a tool only a person may approve
   *                           (OUTLIVES_RUN_TOOLS) met a gate with nobody to
   *                           ask, or nobody answered in time
   *
   * A request to a site the user did not name is sent only on "user_allow": an
   * approval nobody clicked does not count for it.
   */
  reason?: "user_allow" | "user_deny" | "aborted" | "unattended_denied" | "needs_person";
}

/** Who started a run, shown with its approvals and questions. */
export interface RunOrigin {
  kind: "chat" | "flow" | "subagent" | "remote" | "other";
  /** Chat title, card name, or the subagent's task. */
  label?: string;
  /** For a subagent: the run that started it. */
  parent?: RunOrigin;
}

/** Extra facts shown with a confirmation. */
export interface ConfirmContext {
  /** Set when the call would contact a site the user did not name. */
  egress?: EgressTarget;
  /** For desktop input: where it lands, as the approval names it. */
  computerUse?: ComputerUseTarget;
  /** For `agent_undo`: the change it reverts, as the approval names it. */
  undo?: UndoTarget;
  /** For `kill_process`: the process it signals, as the approval names it. */
  kill?: KillTarget;
  /** For a click or typed text in the browser tool: the page it lands on. */
  page?: string;
  /** False when asked from inside a tool rather than by the run's own approval
   *  step: run-wide choices ("allow remaining…", "also approve…") do not apply. */
  offersRunChoices?: boolean;
  /** Why this asks although the user has Full access on. */
  fullAccessStop?: StopReason;
  /** The run that asks. */
  origin?: RunOrigin;
  /** Aborts when that run stops; the request is then withdrawn. */
  signal?: AbortSignal;
}

/** The undo entry an `agent_undo` approval names: the newest one when the
 *  approval was asked. Only that entry is reverted. */
export interface UndoTarget {
  id: number;
  path: string;
  kind: string;
  /** A move: the entry goes back here. */
  moved_from?: string;
  /** The change made the file, so undo deletes it. */
  was_absent: boolean;
  /** Undo recreates a deleted folder, or writes back what a delete removed
   *  from it. */
  folder: boolean;
}

/**
 * Where a Computer Use action lands. `app` is set for typing and keys: they go
 * to that app only. `points` names the app in front at each pointer point.
 */
export interface ComputerUseTarget {
  app?: CuInputApp;
  points?: { x: number; y: number; owner: string }[];
}

export interface AgentRunOptions {
  model: string;
  messages: Message[];
  /**
   * The user's own words for this run, without attached memories or document
   * excerpts. Set by interactive chat, where a requested file that was only
   * pasted into the reply gets another try.
   */
  requestText?: string;
  conversationId: number;
  workspaceRoot: string | null;
  /**
   * Which LLM backend to run the tool-calling loop against. Defaults to
   * "ollama" when omitted (back-compat). MLX uses the OpenAI-compatible
   * `/v1/chat/completions` endpoint; native (mistralrs) has no tool-call
   * support and the runner rejects it before the loop starts.
   */
  backend?: AgentBackend;
  /**
   * Connection details for the MLX backend (host/port/model). Required when
   * `backend === "mlx"`; ignored otherwise. Ollama uses a fixed local URL.
   */
  serverStatus?: ServerStatus | null;
  /** Optional system-prompt override (from active preset). */
  systemPromptOverride?: string;
  /**
   * Tools this run may call. Absent = no restriction; an empty list = nothing
   * allowed. Pickers and presets, where an empty selection means "all", go
   * through `allowlistFromSelection` first.
   */
  toolAllowlist?: string[];
  /** Optional tool-calling fitness hint. When omitted the runner derives it
   *  from `model` via classifyToolFitness; "weak" appends a JSON-format nudge
   *  to the system prompt to lift small/abliterated models' tool-call rate. */
  modelFitness?: import("../model-capabilities").ToolFitness;
  /** Run the project's own tests when the model says it is done after changing
   *  files, and let it fix what fails (runner/test-check.ts). Chats only. */
  testBeforeDone?: boolean;
  /** Session-scoped flags: dangerous tools auto-approved if true. */
  approveAllShell?: boolean;
  approveAllWrite?: boolean;
  /**
   * Dry-run mode. When true, side-effectful tools (`write_file`, `edit_file`,
   * `multi_edit`, `run_shell`, `applescript_run`, `browser_navigate`,
   * `browser_click`, `browser_fill`) are short-circuited in the dispatcher —
   * they return a `{ok:true, dry_run:true, would_*:...}` payload instead of
   * invoking the Tauri command. Read-only tools execute normally.
   */
  dryRun?: boolean;
  /** Routine shell commands approved this session (e.g. "git status"); see
   *  shell-approvals.ts. */
  approvedShellPrefixes?: string[];
  /** Called with the routine command the user chose to approve this session. */
  onApproveShellPrefix?: (prefix: string) => void;
  /**
   * Fires when a canonical message lands in the runner's message array
   * (assistant reply, assistant-with-tool-calls, tool result) — STRUCTURAL
   * changes only, never per streamed token. In-flight assistant text is
   * delivered exclusively through `onAssistantDelta`; consumers that want a
   * live bubble must accumulate deltas themselves (and coalesce to frames).
   */
  onUpdate: (msgs: Message[]) => void;
  onStatusChange: (status: AgentStatus) => void;
  onMetrics?: (m: AgentMetrics) => void;
  /**
   * Optional durable checkpoint hook (item 4A). Fires after a turn's
   * tool-results have settled, at most once per 4 new turns or 4 seconds, and
   * once more when the run exits, with this run's agent turns so far (system,
   * user and earlier-history turns excluded). Interactive sends wire this to `api.agentRunCheckpoint`
   * so an interrupted long run leaves a durable shadow record.
   *
   * ABSENT (the default — subagents, flows, and tests set nothing) makes the
   * runner byte-identical to its prior behaviour: no checkpoint IPC fires.
   */
  onCheckpoint?: (turns: CheckpointTurn[]) => void;
  /**
   * Optional: fires for each raw content delta from the streaming LLM
   * response. The ONLY channel carrying in-flight assistant text — render
   * the live bubble from this, then drop the accumulator when `onUpdate`
   * delivers the canonical message that absorbed it.
   */
  onAssistantDelta?: (text: string) => void;
  /** Optional: the final answer was cut off at the length limit. */
  onReplyCut?: () => void;
  /**
   * Optional: the transport retried the in-flight stream (transient 5xx /
   * connection fault). Any text accumulated from `onAssistantDelta` for the
   * current turn belongs to the abandoned attempt — discard it.
   */
  onStreamReset?: () => void;
  /**
   * Mid-run steering (W4-SEND item 3). Called at each turn boundary (before the
   * runner composes the next LLM request) to drain any user messages queued
   * while the run is in flight. Returned strings are appended as `user` turns so
   * the model sees the new guidance WITHOUT aborting the run. Returning an empty
   * array (or omitting the callback entirely — the default) leaves the loop
   * byte-identical to its prior behaviour. The caller owns the queue and is
   * responsible for clearing it as it drains.
   *
   * Also called when a reply would end the run, with that reply: if messages
   * are waiting, the run goes on with them and the reply is not its last one.
   */
  drainSteeringMessages?: (reply?: string) => SteeringMessage[];
  requestConfirmation: (
    toolName: string,
    args: Record<string, unknown>,
    risk: Risk,
    context?: ConfirmContext,
  ) => Promise<ConfirmDecision>;
  signal: AbortSignal;
  /**
   * Who started the run: shown with every approval and question it raises.
   * Absent = described as "an agent run".
   */
  origin?: RunOrigin;
  /**
   * The user's Full access choice, read again for every call so switching it
   * takes effect at once. While true, only the calls full-access.ts names ask.
   * Set by interactive chat alone; subagents inherit it.
   */
  fullAccess?: () => boolean;
  /** Internal: depth counter for spawn_subagent recursion guard. */
  _subagentDepth?: number;
  /**
   * Requests to hosts the user did not name, once local, private or untrusted
   * content is in the run. "ask" = confirm with the full address shown, "deny"
   * = refuse, "allow" = send. Absent = ask the person; an approval that did not
   * come from a person counts as a refusal.
   */
  egressPolicy?: EgressPolicy;
  /**
   * What the run has read and which hosts are cleared. Subagents and Flow card
   * helpers receive their parent's object; absent = a new one is built from
   * `messages`.
   */
  egressState?: EgressState;
  /**
   * What the run leaves behind and stops when it ends. The Flow runner shares
   * one between a run's cards and stops it after the last; helpers receive
   * their parent's. Absent = the loop makes its own and stops it at its end.
   */
  runTasks?: RunTasks;
  /**
   * Optional pre-loaded project policy. The runner will also load one
   * lazily from `workspaceRoot` on start, but callers can short-circuit
   * that by passing the policy directly (used in tests).
   */
  projectPolicy?: ProjectPolicy | null;
  /**
   * Explicit context-window size in tokens. When omitted the context
   * manager resolves it from `model`. Used to budget the sent message
   * array so a small-context model can't evict the system prompt.
   */
  contextTokens?: number;
  /**
   * Ollama keep_alive for local requests ("5m" | "30m" | "-1"). Settings-
   * driven; defaults to "30m" in the chat layer (the daemon's own 5m makes
   * idle reloads of 20-60GB models painfully common).
   */
  keepAlive?: string;
  /** Names of the user's registered call_api targets, surfaced in the system
   *  prompt so the model knows which APIs it can call. */
  savedApiNames?: string[];
  /**
   * Max agent tool-turns for this run. Overrides the runner default (80),
   * clamped to [5, 400]. Wired from the `agent_max_iterations` setting so long
   * multi-file builds can raise the ceiling. Absent = default.
   */
  maxIterations?: number;
  /**
   * Per-conversation model parameter overrides. When provided, the agent
   * chat clients thread these into the backend request. Null fields fall
   * back to backend defaults.
   */
  params?: ChatParams | null;
  /**
   * Optional workflow_runs.id when this loop is invoked from a workflow
   * card. Threaded into every `recordAuditSafe` call so the audit row can
   * be correlated back to the run that produced it (schema v12). Null /
   * omitted for interactive chat turns.
   */
  workflowRunId?: number | null;
  /**
   * Handle of the Flow run a card belongs to, from the workflow runner. Only a
   * run holding the handle of the pad in use may call the workflow-only tools;
   * subagents inherit it. Absent outside a Flow.
   */
  workflowPad?: ScratchpadRun | null;
  /**
   * True when nobody can answer an approval in this run (a scheduled Flow).
   * Tools only a person may approve (OUTLIVES_RUN_TOOLS) are then neither
   * offered nor run; subagents inherit it.
   */
  noPersonToAsk?: boolean;
  /**
   * RESUME: prior agent turns rehydrated from a durable checkpoint, to continue
   * an interrupted long run. When present (and non-empty) the runner appends
   * these as already-settled history AFTER the incoming `messages` (which carry
   * the original user prompt + system context) and BEFORE the loop's first LLM
   * call, then inserts a single conservative re-validation system note so the
   * model treats the prior work as DONE history rather than re-doing it.
   *
   * The turns are the exact `CheckpointTurn` shadow the runner emitted: an
   * assistant turn that carried tool_calls is the JSON `{ content, tool_calls }`
   * envelope (decoded here). Past tool calls are NEVER re-executed — they are
   * reconstructed as history only. Absent/empty = a normal (non-resume) run,
   * byte-identical to today.
   */
  resumeFromTurns?: CheckpointTurn[];
  /**
   * GLOBAL list of tool names the user switched OFF in the Skills & Tools hub
   * (settings.disabled_tools). Not advertised, and refused if called, on top of
   * `toolAllowlist`. Absent/empty = nothing disabled.
   */
  disabledTools?: string[];
  /**
   * MCP server configs (settings.mcp_servers). Tools from any server whose
   * config says `enabled === false` are not advertised, and refused if called.
   * Absent/empty = no server switched off.
   */
  mcpServerConfigs?: McpServerConfig[];
  /**
   * Gated macOS "Computer Use" mode (settings.computer_use_enabled). When true,
   * the cu_* desktop-control tools are advertised + permitted and screenshot
   * tool results are fed back to the model as vision input. Default false:
   * cu_* tools are dropped from the advertised list AND hard-blocked at dispatch.
   */
  computerUseEnabled?: boolean;
  /**
   * The caller prepared this run for `workspaceRoot` and holds that folder for
   * it (Flow cards). If another folder is in force when the run starts, it
   * stops instead of following the change.
   */
  workspacePinned?: boolean;
  /**
   * Offer the user's enabled Claude Skills in this run's context. Default
   * false: only interactive chat sets it; flow cards set it when their
   * allowlist includes load_claude_skill; remote runs never do.
   */
  injectSkills?: boolean;
  /**
   * With `injectSkills`, also put the full text of pinned skills in the
   * context and apply their tool limits. Only interactive chat sets it; in
   * other runs pinned skills are listed with the rest and load on demand.
   */
  pinnedSkills?: boolean;
}

/**
 * Base model parameters applied to every agent chat turn, regardless of
 * backend. Per-conversation `ChatParams` override individual fields; this is
 * the shared default so agent behaviour is portable across ollama/mlx/native.
 */
export interface AgentChatConfig {
  temperature: number;
  top_p: number;
  /** Upper bound on generated tokens (ollama `num_predict` / OpenAI `max_tokens`). */
  max_tokens: number;
  /** Context-window size hint in tokens. */
  context_size: number;
}

/**
 * The single shared default. Resolved once and applied uniformly across the
 * three backend clients' agent paths. A low temperature keeps tool-calling
 * deterministic; the token cap stops a runaway generation.
 */
export const DEFAULT_AGENT_CHAT_CONFIG: AgentChatConfig = {
  temperature: 0.4,
  top_p: 0.95,
  max_tokens: 4096,
  context_size: 8192,
};

/**
 * Reply length for an agent turn on a model running on this Mac. The shared
 * 4096 is about 300 lines of code, and a reasoning model spends part of it
 * thinking, so whole files were cut off before the write_file call was
 * complete. Not higher: a small model that falls into a loop runs to the limit
 * with nothing on screen, about 90 seconds at this size. Paid backends keep the
 * shared default.
 */
const LOCAL_AGENT_MAX_TOKENS = 8_192;

/** The local reply length that fits a context window: at most half of it. */
export function localAgentMaxTokens(contextTokens?: number): number {
  const base = DEFAULT_AGENT_CHAT_CONFIG.max_tokens;
  if (contextTokens == null) return LOCAL_AGENT_MAX_TOKENS;
  return Math.min(
    LOCAL_AGENT_MAX_TOKENS,
    Math.max(base, Math.floor(contextTokens / 2)),
  );
}

/**
 * Merge per-conversation `ChatParams` over the base `AgentChatConfig`. Null /
 * undefined fields fall through to the base default — this is the override
 * layer, not a replacement.
 */
export function resolveAgentChatConfig(
  params?: ChatParams | null,
  base: AgentChatConfig = DEFAULT_AGENT_CHAT_CONFIG,
): AgentChatConfig {
  return {
    temperature: params?.temperature ?? base.temperature,
    top_p: params?.top_p ?? base.top_p,
    max_tokens: params?.max_tokens ?? base.max_tokens,
    context_size: base.context_size,
  };
}

/** Resolved per-conversation model parameters threaded into chat requests. */
export interface ChatParams {
  temperature?: number | null;
  top_p?: number | null;
  max_tokens?: number | null;
  /** Replaces the system-prompt; the runner prepends it as a system message. */
  system_prompt?: string | null;
}
