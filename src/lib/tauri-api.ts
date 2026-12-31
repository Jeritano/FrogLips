import { invoke as tauriInvoke, type InvokeArgs } from "@tauri-apps/api/core";
import { registerRemoteOllamaModels } from "./model-locality";
import { storedProvenance } from "./agent-loop/outside-text";

/** Message for a command this window is not allowed to call. */
export const MAIN_WINDOW_ONLY =
  "This can only be done from the main Froglips window.";

/** Calls an app command; one this window may not use fails with MAIN_WINDOW_ONLY. */
function invoke<T>(cmd: string, args?: InvokeArgs): Promise<T> {
  return tauriInvoke<T>(cmd, args).catch((e: unknown) => {
    if (typeof e === "string" && e.includes(`${cmd} not allowed`)) {
      throw MAIN_WINDOW_ONLY;
    }
    throw e;
  });
}

/** Proxy status for the Privacy panel. */
export interface ProxyStatus {
  enabled: boolean;
  url: string | null;
  /** Whether the proxy answers; null when none is set. */
  reachable: boolean | null;
  /** The proxy looks names up, so none are looked up on this Mac. */
  remote_dns: boolean;
  /** Web tools wait for the user to confirm this proxy cannot reach the
   *  local network. */
  needs_confirmation: boolean;
  /** Why nothing but this Mac may be reached until the proxy choice is saved. */
  held: string | null;
  /** Outbound paths that do not use the proxy yet. */
  not_covered: string[];
  /** While no proxy is set here: the one macOS network settings use, which
   *  Froglips does not. `url` is that proxy as an address the field takes. */
  system_proxy?: { label: string; url: string | null } | null;
}

/** Whether the running Ollama service is one Froglips started with the
 *  proxy setting in effect. Froglips restarts its own service when the proxy
 *  setting changes; a service started another way keeps its own setting. */
export interface OllamaServiceStatus {
  /** Something accepts connections on the Ollama port. */
  listening: boolean;
  /** Froglips recorded starting a service. */
  started_by_froglips: boolean;
  /** The recorded process is still running. */
  alive: boolean;
  /** The recorded process is the `ollama` program. */
  is_ollama: boolean;
  /** It got the proxy in effect now (false while outbound is held). */
  proxy_matches: boolean;
  /** All of the above. */
  current: boolean;
  /** A proxy is set (or outbound is held). */
  proxy_set: boolean;
  /** Why nothing but this Mac may be reached now, if outbound is held. */
  held: string | null;
  /** Hash of the proxy in effect (never the URL). */
  proxy_id: string | null;
  /** Why an Ollama Cloud chat would not go through the proxy now; null when
   *  it would, or no proxy is set. */
  cloud_bypass: string | null;
}

/** Mirrors `Plan` in `src-tauri/src/abliterate.rs`. */
export interface AbliteratePlan {
  target: string;
  downloaded: boolean;
  size: number | null;
  free: number | null;
  memory: number | null;
  packed: boolean;
  problem: string | null;
}

/** Mirrors `JobStatus` in `src-tauri/src/abliterate.rs`. */
export interface AbliterateJob {
  running: boolean;
  source: string;
  target: string;
  step: string;
  done: number;
  total: number;
  outcome: {
    asked: number;
    refusedBefore: number;
    refusedAfter: number;
    ordinaryRefused: number;
    change: number | null;
  } | null;
  error: string | null;
}

/** What to look for on Hugging Face. Mirrors `HfModelQuery` in
 *  `src-tauri/src/commands/huggingface.rs`. */
export interface HfModelQuery {
  search?: string;
  author?: string;
  /** Empty means the site's own order (trending). */
  sort?: string;
  ascending?: boolean;
  task?: string | null;
  /** Library, language, license and other tags; a model must carry all. */
  filter?: string[];
  apps?: string[];
  providers?: string[];
  relation?: string | null;
  gated?: boolean | null;
  /** Size range, e.g. `6B` and `32B`. */
  min_params?: string | null;
  max_params?: string | null;
  inference?: boolean;
  full?: boolean;
  cursor?: string | null;
  limit?: number;
}

export interface HfOption {
  id: string;
  label: string;
}

/** Every choice huggingface.co/models offers now, by filter. */
export interface HfFilterOptions {
  tasks: HfOption[];
  libraries: HfOption[];
  apps: HfOption[];
  providers: HfOption[];
  languages: HfOption[];
  licenses: HfOption[];
  other: HfOption[];
}

/** Settle with `p`, or reject as soon as `signal` aborts. The command itself
 *  still finishes in the background; its result is dropped. */
export function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** The process a `kill_process` approval names. Only that process is signalled,
 *  never a later one with the same id. */
export interface KillTarget {
  pid: number;
  /** The signal that is sent, without `SIG`. */
  signal: string;
  name: string;
  /** Its program file; null when the file is gone. */
  path: string | null;
  /** What it was started with. The process can have written anything there. */
  command: string;
  /** When it started. */
  started: string;
}

/**
 * Approval-payload shape — mirrors `ApprovalPayload` in
 * `src-tauri/src/commands/agent.rs`. Only the fields a given tool family
 * requires are set; everything else stays undefined.
 *
 * The Rust side recomputes the binding from these fields at consume time,
 * so a token issued for one payload cannot be silently reused for another
 * within the 60s TTL (a write-file token for `notes.md` can't clobber
 * `~/.bashrc`; a kill token for pid 12345 can't kill pid 1234; etc.).
 */
export interface ApprovalPayload {
  command?: string;
  path?: string;
  from?: string;
  to?: string;
  url?: string;
  pid?: number;
  signal?: string;
  /** Kill: when the process the approval named started. */
  started?: string;
  text?: string;
  bundle_id?: string;
  script?: string;
  title?: string;
  body?: string;
  mcp_command?: string;
  mcp_args?: string[];
  mcp_env_keys?: string[];
  mcp_server?: string;
  mcp_tool?: string;
  /** Request parts bound for http_request / call_api (with url and body). */
  method?: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  /** Shell, code and AppleScript: a person approved running this one call
   *  without the shell sandbox. Bound into the token. */
  unsandboxed?: boolean;
  /** Shell: a person approved this exact command in the approval dialog.
   *  Bound into the token. */
  asked?: boolean;
  /** Shell and code: the person approved that this call may use Ollama's API. */
  use_ollama?: boolean;
  use_mac?: boolean;
  /** Shell, code and background tasks: the run has Full access. */
  full_access?: boolean;
  /** Page loads: the person approved this address of a web app on this Mac. */
  local_app?: boolean;
  /** File writes: the person approved creating the `.env` files among them. */
  new_env?: boolean;
  /** Content of each file, bound when `new_env` is set. */
  contents?: string[];
  /** Shell: nobody was asked, because the command only reads. */
  read_only?: boolean;
  /** Deletes: the file goes to the Trash. */
  to_trash?: boolean;
}

/**
 * One subsystem's recorded health — mirrors `Subsystem` in
 * `src-tauri/src/health.rs`. `state` is the coarse classification; `since` is
 * unix-seconds when the current state began.
 */
export interface HealthSubsystem {
  name: string;
  state: "ok" | "degraded" | "failed";
  reason: string;
  since: number;
}

/** Counts returned by `import_data` (mirrors `ImportSummary` in data_backup.rs). */
export interface ImportSummary {
  conversations: number;
  messages: number;
  memories: number;
  /** Imported memories waiting for review in the Memory panel. */
  memories_pending: number;
  /** Conversations whose system prompt was held until accepted. */
  system_prompts_held: number;
  /** Hidden agent-run rows from older exports that were left out. */
  hidden_rows_skipped: number;
  /** Memories left out because their conversation was not in the file. */
  memories_skipped: number;
}

/**
 * One agent-run checkpoint turn (item 4A) — mirrors `CheckpointTurn` in
 * `src-tauri/src/history.rs`. `turnIndex` is the position within the run; the
 * optional `tool*` fields are set for tool-result / tool-call turns.
 */
export interface CheckpointTurn {
  turn_index: number;
  role: string;
  content: string;
  tool_call_id?: string | null;
  tool_name?: string | null;
  model?: string | null;
}

/**
 * One rehydrated turn from an unfinished run's durable checkpoint (RESUME) —
 * mirrors `RunCheckpointTurn` in `src-tauri/src/history.rs`. `content` is the
 * lossless shadow the runner wrote; an assistant turn that carried tool_calls
 * holds a JSON `{ content, tool_calls }` envelope (the caller parses it back).
 */
export interface RunCheckpointTurn {
  turn_index: number;
  role: string;
  content: string;
  created_at: number;
  tool_call_id?: string | null;
  tool_name?: string | null;
  model?: string | null;
}

/**
 * The most-recent UNFINISHED agent run for a conversation (RESUME) — mirrors
 * `RunCheckpoint` in `src-tauri/src/history.rs`. Returned by
 * `agentRunLatestCheckpoint`; the frontend shows a review-before-continue
 * "Resume run" affordance from it and NEVER auto-resumes.
 */
export interface RunCheckpoint {
  run_id: string;
  started_at: number;
  updated_at: number;
  turns: RunCheckpointTurn[];
}

/**
 * Internal helper: mint a binding-aware approval token. Pre-mints into a
 * local before any further `await`, so a fast burst of dangerous calls
 * can't interleave their mint/consume across the renderer event loop.
 */
async function mintApproval(
  tool: string,
  payload?: ApprovalPayload,
): Promise<string> {
  return await invoke<string>("mint_tool_approval", {
    tool,
    payload: payload ?? null,
  });
}
import type {
  AgentAuditEntry,
  AgentAuditFilter,
  AgentAuditRow,
  AgentAuditStats,
  AgentSessionMetricsEntry,
  AllModels,
  DashboardSummary,
  OllamaSearchPage,
  OllamaTag,
  AppSettings,
  ClaudeSkillPreview,
  ClaudeSkillRow,
  ClaudeSkillSummary,
  BrowserNavigateResult,
  RequestCover,
  BrowserOkResult,
  BrowserScreenshotResult,
  BrowserTextResult,
  ChatImage,
  Conversation,
  ForkTree,
  DirListing,
  GgufFile,
  EditOp,
  EditResult,
  ExistsResult,
  FormatResult,
  GitResult,
  HttpReqInput,
  HttpResp,
  McpServerInfo,
  McpToolDescriptor,
  McpToolReview,
  McpRegistryPage,
  McpTokenStatus,
  Memory,
  Message,
  MessageProvenance,
  MessageSearchHit,
  MultiEditResult,
  ApplyPatchResult,
  MultiReadResult,
  PdfResult,
  ProjectPolicy,
  RagCorpusInfo,
  RagHit,
  RagIngestReport,
  ReadResult,
  ScreenshotResult,
  CuInputApp,
  CuScreenshotResult,
  GatewayStatus,
  SearchResult,
  RawWorkflow,
  RoundtableRunSummary,
  RoundtableRun,
  ServerStatus,
  LlmpmServeStatus,
  ShellOpts,
  WriteReach,
  Granted,
  SandboxStatus,
  ShellResult,
  WriteFolder,
  SystemInfo,
  SkillFull,
  SkillSummary,
  TaskInfo,
  WatchHandle,
  WatchInfo,
  WatchPoll,
  WebFetchResult,
  WebSearchResult,
  MemoryScope,
} from "../types";

/**
 * One persisted workflow run — mirrors the `WorkflowRun` struct serialized by
 * `src-tauri/src/workflows.rs`. `started_at` is unix
 * seconds; `results_json` is the JSON-encoded {@link WorkflowRunResultRecord}
 * summary, or null for an older/empty run.
 */
export interface WorkflowRunRecord {
  id: number;
  workflow_id: number;
  started_at: number;
  status: string;
  results_json: string | null;
}

/**
 * Parsed shape of a run's `results_json` — the persisted form of the runner's
 * `WorkflowRunResult` (see `src/lib/workflow/runner.ts`). Only the fields the
 * Run History view reads are declared; unknown fields are tolerated.
 */
export interface WorkflowRunResultRecord {
  status: "ok" | "failed";
  cards: Array<{
    cardId: string;
    name: string;
    status: "ok" | "error" | "skipped" | "aborted";
    output: string;
    error?: string;
  }>;
  halted?: {
    cardId: string;
    cardName: string;
    key: string;
    value: string;
  } | null;
}

/** Read-only storage stats from the DB maintenance agent (WS4). */
export interface MaintenanceStats {
  db_bytes: number;
  wal_bytes: number;
  archive_bytes: number;
  conversations: number;
  messages: number;
  messages_archived: number;
  agent_audit_rows: number;
  model_perf_rows: number;
  agent_session_metrics_rows: number;
}

/** Outcome of one maintenance phase. */
export interface MaintenancePhaseResult {
  ran: boolean;
  skipped_reason: string | null;
  rows: number;
}

/** Full report from a maintenance pass. */
export interface MaintenanceReport {
  trigger: "scheduled" | "boot" | "manual" | "vacuum";
  started_at: number;
  duration_ms: number;
  bytes_before: number;
  bytes_after: number;
  caps: MaintenancePhaseResult;
  archive: MaintenancePhaseResult;
  reclaim: MaintenancePhaseResult;
  vacuumed: boolean;
}

/**
 * Authoritative per-model facts (item 2) returned by `model_metadata` —
 * mirrors `ModelMetadata` in `src-tauri/src/models.rs`. All fields are
 * best-effort: `null` means the backend didn't expose the value and the
 * caller should keep its name-based heuristic.
 */
export interface ModelMetadata {
  /** Real context window in tokens, or null when unknown. */
  context_length: number | null;
  /** The most tokens the model can hold, when `context_length` is less. */
  max_context?: number | null;
  /** Ollama and MLX only: the model can think before it answers. */
  thinks?: boolean | null;
  /** The thinking levels it offers, weakest first; "off" when it lists that. */
  thinking_levels?: string[];
  /** The level it uses by itself. */
  thinking_default?: string | null;
  /** Whether the model accepts images, or null when undeterminable. */
  vision: boolean | null;
  /** Ollama only: whether the model runs on a remote host; null = unknown. */
  remote?: boolean | null;
  /** Which authority answered: "ollama" | "ollama-manifest" | "mlx-config" | "native-config" | "none". */
  source: string;
}

/** The agent workspace as the native side sees it right now. */
export interface WorkspaceStatus {
  /** Canonical root, or null when none was chosen (home folder). */
  workspace_root: string | null;
  /** The chosen folder, when it cannot be reached. File access is off then. */
  unavailable: string | null;
}

/** One registered agent run and the workspace it must use. */
export interface RunLease extends WorkspaceStatus {
  token: string;
}

/** Result of an agent move or copy; `undo_note` says what undo cannot put back. */
export interface AgentFileOpResult {
  from: string;
  to: string;
  undo_note?: string;
}

export const api = {
  listAllModels: async () => {
    const all = await invoke<AllModels>("list_all_models");
    // Record where each listed Ollama model runs (entries that cannot tell
    // leave earlier answers alone).
    registerRemoteOllamaModels(all?.ollama);
    return all;
  },
  /**
   * Authoritative context window + vision capability for one model, sourced
   * from the backend itself (Ollama `/api/show`, or the MLX/native HF
   * `config.json`) instead of a name regex. `backend` is "ollama" | "mlx" |
   * "native". Never throws meaningfully — returns all-null on an unreachable
   * daemon / missing config so callers fall back to the heuristic.
   */
  modelMetadata: (model: string, backend: string) =>
    invoke<ModelMetadata>("model_metadata", { model, backend }),
  /** See `fitOllamaWindow`. */
  ollamaFitWindow: (model: string, tokens: number, exact: boolean) =>
    invoke<void>("ollama_fit_window", { model, tokens, exact }),
  startServer: (model: string, backend: string) =>
    invoke<ServerStatus>("start_server", { model, backend }),
  stopServer: () => invoke<void>("stop_server"),
  serverStatus: () => invoke<ServerStatus>("server_status"),
  /** Address and per-launch secret of the MLX server for `model`, once it has
   *  loaded. Switches the server to `model` if another one is loaded; rejects
   *  when no model is running. */
  mlxEndpoint: (model: string) =>
    invoke<{ base_url: string; token: string }>("mlx_endpoint", { model }),

  /** Live host-machine facts (RAM / cores / CPU) for hardware-aware model sizing. */
  systemInfo: () => invoke<SystemInfo>("system_info"),

  // ── llmpm (LLM package manager: install + serve HF models locally) ─────
  /** Whether the `llmpm` CLI is on the machine + its resolved path. */
  llmpmAvailable: () =>
    invoke<{ available: boolean; bin: string | null; reason: string | null }>(
      "llmpm_available",
    ),
  /** Installed llmpm models (scanned from ~/.llmpm/models). */
  llmpmInstalledModels: () =>
    invoke<{ repo: string; backend: string }[]>("llmpm_installed_models"),
  /** Install a model. Emits `llmpm-install-progress {repo,line}`; resolves on
   *  completion. `quant` (e.g. "Q4_K_M") makes a GGUF install non-interactive. */
  llmpmInstall: (repo: string, quant?: string) =>
    invoke<void>("llmpm_install", { repo, quant: quant ?? null }),
  /** Serve a model; resolves once the OpenAI endpoint is ready. Returns the
   *  base_url to register as a custom backend. */
  llmpmServe: (repo: string) =>
    invoke<LlmpmServeStatus>("llmpm_serve", { repo }),
  /** Stop the managed llmpm serve process. */
  llmpmStop: () => invoke<void>("llmpm_stop"),
  /** Current serve status. */
  llmpmServeStatus: () => invoke<LlmpmServeStatus>("llmpm_serve_status"),

  /** One page of the Hugging Face model list. */
  hfListModels: (query: HfModelQuery, signal?: AbortSignal) =>
    abortable(
      invoke<{ models: unknown[]; next: string | null }>("hf_list_models", {
        query,
      }),
      signal,
    ),
  /** How many models match; null when the site doesn't say. */
  hfCountModels: (query: HfModelQuery, signal?: AbortSignal) =>
    abortable(invoke<number | null>("hf_count_models", { query }), signal),
  hfFilterOptions: () => invoke<HfFilterOptions>("hf_filter_options"),
  /** All files of a Hugging Face model repo, folders included. */
  hfRepoFiles: (repo: string, signal?: AbortSignal) =>
    abortable(invoke<unknown[]>("hf_repo_files", { repo }), signal),
  /** A ModelScope card image as a `data:` URL. */
  modelscopeImage: (url: string) =>
    invoke<string>("modelscope_image", { url }),
  /** Look for an app update; null when up to date. */
  appUpdateCheck: () =>
    invoke<{ version: string } | null>("app_update_check"),
  /** Download and install the version the last check found. */
  appUpdateInstall: (version: string) =>
    invoke<void>("app_update_install", { version }),

  /** Search the ModelScope text-gen catalog. */
  modelscopeSearch: (query?: string) =>
    invoke<
      {
        repo: string;
        name: string;
        org: string;
        downloads: number;
        stars: number;
        last_updated: number;
        task: string | null;
        support_api_inference: boolean;
        avatar: string | null;
        cover: string | null;
      }[]
    >("modelscope_search", { query: query ?? null }),

  /** Append a single line to ~/.local-llm-app/diag.log. Best-effort —
   *  callers should `.catch(() => undefined)`. Used for on-disk
   *  diagnostic capture (in-memory ring is volatile across restart). */
  appendDiagLog: (line: string) => invoke<void>("append_diag_log", { line }),
  pullOllamaModel: (name: string) =>
    invoke<string>("pull_ollama_model", { name }),
  pullHfModel: (repoId: string) => invoke<string>("pull_hf_model", { repoId }),
  // True while a HuggingFace pull is in flight for this repo. Used to refuse
  // auto-starting a model that is still downloading (which would spawn a second
  // racing downloader and corrupt the pull).
  modelDownloadActive: (repoId: string) =>
    invoke<boolean>("model_download_active", { repoId }),
  /** End a running download: the Ollama name, the Hugging Face repo, or
   *  `repo/file` for one GGUF file. */
  stopDownload: (id: string) => invoke<boolean>("stop_download", { id }),
  /** What making a copy without refusals needs, and why it can't be made.
   *  `size` is what the model weighs on Hugging Face, for one not here yet. */
  abliteratePlan: (source: string, bits: 4 | 8 | null, size: number | null) =>
    invoke<AbliteratePlan>("abliterate_plan", { source, bits, size }),
  /** Returns at once; follow the job with `useAbliterateJob`. */
  abliterateStart: (source: string, bits: 4 | 8 | null) =>
    invoke<void>("abliterate_start", { source, bits }),
  abliterateStatus: () => invoke<AbliterateJob | null>("abliterate_status"),
  abliterateStop: () => invoke<boolean>("abliterate_stop"),
  /** One page of ollama.com's model search. */
  ollamaSearch: (query: {
    search?: string;
    capabilities?: string[];
    newest?: boolean;
    page?: number;
  }) => invoke<OllamaSearchPage>("ollama_search", { query }),
  /** Every downloadable version of an Ollama model. */
  ollamaTags: (model: string) => invoke<OllamaTag[]>("ollama_tags", { model }),
  deleteOllamaModel: (name: string) =>
    invoke<void>("delete_ollama_model", { name }),
  deleteMlxModel: (repoId: string) =>
    invoke<void>("delete_mlx_model", { repoId }),
  openExternal: (url: string) => invoke<void>("open_external", { url }),
  /** Bounce the Dock icon once, for a question while another app is in front. */
  requestAttention: () => invoke<void>("request_attention"),

  // Local crash log — returns the last ~64 KB of `~/.local-llm-app/crash.log`,
  // or an empty string when no crashes have been recorded.
  readCrashLog: () => invoke<string>("read_crash_log"),

  // Reveal the log/data directory (`~/.local-llm-app`, home of app.log /
  // crash.log / diag.log / the DB) in Finder. Backend-driven LaunchServices
  // open — no path crosses from the caller.
  revealLogDir: () => invoke<void>("reveal_log_dir"),

  // Subsystem health/degradation registry snapshot. Observational only — the
  // UI renders a "Degraded" pill from any non-`ok` entry and opens the
  // Diagnostics panel. Empty array = nothing degraded.
  healthSnapshot: () => invoke<HealthSubsystem[]>("health_snapshot"),

  // DB recovery / availability notices for the startup banner. `dbRecoveryNotice`
  // returns the quarantine path of a corrupt DB found + moved aside on boot (a
  // fresh DB was recreated in its place); `dbUnavailableNotice` returns the
  // pool-build failure string (disk full, permission denied, …) so the UI can
  // surface the cause instead of a cascade of generic IPC errors. Both `null`
  // when the DB is healthy.
  dbRecoveryNotice: () => invoke<string | null>("db_recovery_notice"),
  dbUnavailableNotice: () => invoke<string | null>("db_unavailable_notice"),

  // Data backup / export / import. `backupDatabase` writes a single-file copy
  // of the SQLite DB; `exportData` serialises conversations + messages +
  // memory to JSON; `importData` additively merges such a JSON export back in
  // and throws on a schema mismatch.
  backupDatabase: (destPath: string) =>
    invoke<void>("backup_database", { destPath }),
  exportData: (destPath: string) => invoke<void>("export_data", { destPath }),
  importData: (srcPath: string) =>
    invoke<ImportSummary>("import_data", { srcPath }),
  exportDiagnosticsBundle: (destPath: string) =>
    invoke<void>("export_diagnostics_bundle", { destPath }),

  listConversations: () => invoke<Conversation[]>("list_conversations"),
  createConversation: (title: string, model: string | null) =>
    invoke<number>("create_conversation", { title, model }),
  deleteConversation: (id: number) =>
    invoke<void>("delete_conversation", { id }),
  renameConversation: (id: number, title: string) =>
    invoke<void>("rename_conversation", { id, title }),
  // Per-conversation model parameter overrides. `params` is a JSON string
  // (`{temperature,top_p,max_tokens,system_prompt}`) or null to clear.
  updateConversationParams: (id: number, params: string | null) =>
    invoke<void>("update_conversation_params", { id, params }),
  // Conversation organisation — pin, tags, and full-text message search.
  // `tags` is a raw JSON array string (or null to clear). `searchMessages`
  // returns the conversation ids whose messages match, with a snippet.
  setConversationPinned: (id: number, pinned: boolean) =>
    invoke<void>("set_conversation_pinned", { id, pinned }),
  setConversationTags: (id: number, tags: string | null) =>
    invoke<void>("set_conversation_tags", { id, tags }),
  /** [level (1=ok,2=warn,4=critical), total_ram_gb] */
  ramPressure: () => invoke<[number, number]>("ram_pressure"),
  /**
   * Native dictation. webkitSpeechRecognition is default-denied
   * inside WKWebView (no wry speech permission delegate), so recognition
   * runs app-side: AVAudioEngine → SFSpeechRecognizer, transcripts arrive
   * via "dictation-partial" / "dictation-end" / "dictation-error" events.
   * The first start blocks on the macOS mic + speech TCC prompts.
   */
  dictationStart: () => invoke<void>("dictation_start"),
  dictationStop: () => invoke<void>("dictation_stop"),
  /** Record one per-reply perf sample into the durable ledger. */
  modelPerfRecord: (sample: {
    model: string;
    backend: string;
    ttft_ms: number;
    tok_per_sec: number;
    completion_tokens: number;
    cold_load: boolean;
  }) => invoke<void>("model_perf_record", { sample }),
  /** Per-model perf aggregates (warm-only TTFT; pure-decode tok/s). */
  modelPerfSummary: () =>
    invoke<
      Array<{
        model: string;
        backend: string;
        samples: number;
        avg_tok_per_sec: number;
        avg_ttft_ms: number;
        last_ts: number;
      }>
    >("model_perf_summary"),
  /** Message-level FTS5 search (BM25-ranked, snippeted). */
  searchMessagesFts: (query: string, limit: number) =>
    invoke<import("../types").FtsMessageHit[]>("search_messages_fts", {
      query,
      limit,
    }),
  searchMessages: (query: string) =>
    invoke<MessageSearchHit[]>("search_messages", { query }),
  listMessages: async (conversationId: number) => {
    // Backend returns `images` and `provenance` as JSON-encoded strings (the
    // literal SQLite columns). Parse here so callers see the typed shapes
    // declared on `Message`. Bad JSON → drop the field rather than throw,
    // mirroring the way we treat other recoverable persistence quirks.
    type RawMsg = Omit<Message, "images" | "provenance"> & {
      images?: string | null;
      provenance?: string | null;
    };
    const raw = await invoke<RawMsg[]>("list_messages", { conversationId });
    return raw.map((m) => {
      const { images: rawImages, provenance: rawRecord, ...rest } = m;
      const out: Message = { ...rest };
      if (typeof rawImages === "string" && rawImages.length > 0) {
        try {
          const parsed = JSON.parse(rawImages) as ChatImage[];
          if (Array.isArray(parsed)) out.images = parsed;
        } catch {
          /* drop */
        }
      }
      // A record that cannot be read names no sites; a reply without a usable
      // one counts as written from outside content.
      const record = storedProvenance(m.role, rawRecord);
      if (record) out.provenance = record;
      return out;
    });
  },
  addMessage: (
    conversationId: number,
    role: string,
    content: string,
    model?: string | null,
    images?: ChatImage[] | null,
    provenance?: MessageProvenance | null,
  ) =>
    invoke<number>("add_message", {
      conversationId,
      role,
      content,
      model: model ?? null,
      // Persist as a JSON string in the messages.images TEXT column. Skipping
      // when there are no attachments keeps the column NULL for the common case.
      imagesJson: images && images.length > 0 ? JSON.stringify(images) : null,
      provenanceJson: provenance ? JSON.stringify(provenance) : null,
    }),
  /** Durable per-iteration agent checkpoint (item 4A). Writes the run's turns
   *  atomically; idempotent on (runId, turnIndex). Checkpoint rows are invisible
   *  to listMessages — this persists a shadow record for a future recovery
   *  feature. Returns the number of turn rows written. */
  agentRunCheckpoint: (
    runId: string,
    convId: number,
    turns: CheckpointTurn[],
  ) => invoke<number>("agent_run_checkpoint", { runId, convId, turns }),
  /** RESUME: fetch the most-recent UNFINISHED run checkpoint for a conversation,
   *  or null when nothing is resumable. A pure read — performs no resume side
   *  effect. The caller shows a review-before-continue affordance and never
   *  auto-resumes. */
  agentRunLatestCheckpoint: (convId: number) =>
    invoke<RunCheckpoint | null>("agent_run_latest_checkpoint", { convId }),
  /** RESUME: mark a run's checkpoint set FINISHED so it's never re-offered for
   *  resume (on completion, dismissal, or after a successful resume). Idempotent;
   *  returns the number of shadow rows flipped. */
  agentRunClose: (runId: string, convId: number) =>
    invoke<number>("agent_run_close", { runId, convId }),
  deleteMessage: (id: number) => invoke<void>("delete_message", { id }),

  // Conversation branching — `conversationFork` deep-copies messages from
  // `sourceId` up to (and including) `atMessageId` into a fresh conversation
  // and records the parent ref on the new row.
  conversationFork: (sourceId: number, atMessageId: number) =>
    invoke<number>("conversation_fork", { sourceId, atMessageId }),
  conversationForkTree: (rootId: number) =>
    invoke<ForkTree>("conversation_fork_tree", { rootId }),

  // Memory
  addMemory: (args: {
    content: string;
    conversationId?: number | null;
    sourceMsgId?: number | null;
    tags?: string;
    embedding?: number[];
    status?: "active" | "pending" | "archived";
    scope?: "global" | "project" | "conversation";
    projectRoot?: string | null;
  }) =>
    invoke<number>("add_memory", {
      content: args.content,
      conversationId: args.conversationId ?? null,
      sourceMsgId: args.sourceMsgId ?? null,
      tags: args.tags ?? "",
      embedding: args.embedding ?? null,
      status: args.status ?? "active",
      scope: args.scope ?? "global",
      projectRoot: args.projectRoot ?? null,
    }),
  listMemories: (
    status?: "active" | "pending" | "archived",
    cwd?: string | null,
    convId?: number | null,
  ) =>
    invoke<Memory[]>("list_memories", {
      status: status ?? null,
      cwd: cwd ?? null,
      convId: convId ?? null,
    }),
  deleteMemory: (id: number) => invoke<void>("delete_memory", { id }),
  /** `embedding` is stored only when the memory has none (approved import). */
  updateMemoryStatus: (
    id: number,
    status: "active" | "pending" | "archived",
    embedding?: number[] | null,
  ) =>
    invoke<void>("update_memory_status", {
      id,
      status,
      embedding: embedding ?? null,
    }),
  touchMemory: (id: number) => invoke<void>("touch_memory", { id }),
  touchMemories: (ids: number[]) => invoke<void>("touch_memories", { ids }),
  searchMemoriesKeyword: (
    query: string,
    limit?: number,
    ctx?: { cwd?: string | null; convId?: number | null },
  ) =>
    invoke<Memory[]>("search_memories_keyword", {
      query,
      limit: limit ?? 5,
      cwd: ctx?.cwd ?? null,
      convId: ctx?.convId ?? null,
    }),
  searchMemoriesVector: (
    embedding: number[],
    limit?: number,
    minScore?: number,
    ctx?: { cwd?: string | null; convId?: number | null },
  ) =>
    invoke<Memory[]>("search_memories_vector", {
      embedding,
      limit: limit ?? 5,
      minScore: minScore ?? 0.55,
      cwd: ctx?.cwd ?? null,
      convId: ctx?.convId ?? null,
    }),
  /** A stored memory that says the same and is seen wherever a new one with
   *  this scope would be. */
  findDuplicateMemory: (
    embedding: number[],
    threshold: number,
    audience: {
      scope: MemoryScope;
      projectRoot?: string | null;
      conversationId?: number | null;
    },
  ) =>
    invoke<number | null>("find_duplicate_memory", {
      embedding,
      threshold,
      scope: audience.scope,
      projectRoot: audience.projectRoot ?? null,
      convId: audience.conversationId ?? null,
    }),
  /** Drop the Rust embedding cache (call on embedding-model change). */
  memoryInvalidateEmbeddingCache: () =>
    invoke<void>("memory_invalidate_embedding_cache"),
  // Scope mutators
  memoryPromote: (id: number) => invoke<void>("memory_promote", { id }),
  memoryDemote: (id: number) => invoke<void>("memory_demote", { id }),
  memorySetContext: (
    id: number,
    projectRoot?: string | null,
    convId?: number | null,
  ) =>
    invoke<void>("memory_set_context", {
      id,
      projectRoot: projectRoot ?? null,
      convId: convId ?? null,
    }),

  // Dangerous-tool capability gate. Each dangerous wrapper mints a single-use,
  // 60s token bound to a Rust command name AND to a tool-family-specific
  // payload (path, pid+signal, url, etc.), and passes the same payload to the
  // IPC call so the Rust side can recompute the SHA-256 binding from the live
  // arguments and refuse a token that was approved for a different payload.
  //
  // Payload shape mirrors `ApprovalPayload` in src-tauri/src/commands/agent.rs.
  // Only the fields the target tool requires need to be set; the rest stay
  // undefined (the canonical-string builder substitutes empty strings).

  // Agent tools
  agentReadFile: (path: string, offset?: number, limit?: number) =>
    invoke<ReadResult>("agent_read_file", {
      path,
      offset: offset ?? null,
      limit: limit ?? null,
    }),
  agentListDir: (path: string) =>
    invoke<DirListing>("agent_list_dir", { path }),
  agentRunShell: async (command: string, opts?: ShellOpts, opId?: string) =>
    invoke<ShellResult>("agent_run_shell", {
      command,
      opts: opts ?? null,
      opId: opId ?? null,
      approval: await mintApproval("agent_run_shell", {
        command,
        unsandboxed: opts?.allow_unsandboxed === true || undefined,
        asked: opts?.asked === true || undefined,
        use_ollama: opts?.use_ollama === true || undefined,
        use_mac: opts?.use_mac === true || undefined,
        full_access: opts?.full_access === true || undefined,
        read_only: opts?.read_only === true || undefined,
      }),
    }),
  agentCancelShell: (opId: string) =>
    invoke<void>("agent_cancel_shell", { opId }),
  /** Whether the shell sandbox is in force, and why not when it is off. */
  agentSandboxStatus: () => invoke<SandboxStatus>("agent_sandbox_status"),
  /** The folders the person added that sandboxed commands may write to. */
  agentWriteFoldersList: () =>
    invoke<WriteFolder[]>("agent_write_folders_list"),
  /** Opens the native folder picker; the folder the person picks is added
   *  when commands may write there. Unchanged when they cancel. */
  agentWriteFoldersAdd: () =>
    invoke<WriteFolder[]>("agent_write_folders_add"),
  agentWriteFoldersRemove: (path: string) =>
    invoke<WriteFolder[]>("agent_write_folders_remove", { path }),
  agentRunCode: async (
    language: string,
    code: string,
    timeoutSecs?: number,
    opId?: string,
    allowUnsandboxed?: boolean,
    granted: Granted = {},
    reach: WriteReach = {},
  ) =>
    invoke<ShellResult>("agent_run_code", {
      language,
      code,
      opts: {
        timeout_secs: timeoutSecs,
        allow_unsandboxed: allowUnsandboxed,
        use_ollama: granted.ollama === true || undefined,
        use_mac: granted.mac === true || undefined,
        asked: reach.asked === true || undefined,
        full_access: reach.fullAccess === true || undefined,
      } satisfies ShellOpts,
      opId: opId ?? null,
      // Approval bound to language+code (same fields the Rust side hashes).
      approval: await mintApproval("agent_run_code", {
        command: code,
        text: language,
        unsandboxed: allowUnsandboxed === true || undefined,
        use_ollama: granted.ollama === true || undefined,
        use_mac: granted.mac === true || undefined,
        asked: reach.asked === true || undefined,
        full_access: reach.fullAccess === true || undefined,
      }),
    }),
  // `newEnv`: a person approved creating this `.env` file with this content.
  agentWriteFile: async (path: string, content: string, newEnv = false) =>
    invoke<string>("agent_write_file", {
      path,
      content,
      newEnv: newEnv || null,
      approval: await mintApproval("agent_write_file", {
        path,
        ...(newEnv && { new_env: true, contents: [content] }),
      }),
    }),
  // Multi-file write in a single call + single approval. The approval token is
  // bound to the sorted file paths joined by newline — the SAME string the
  // Rust `agent_write_files` binding recomputes and hashes (carried as the
  // `path` field of the approval payload). Sorting client-side makes the
  // binding order-independent so {a.ts, b.ts} and {b.ts, a.ts} mint/consume
  // the same token.
  agentWriteFiles: async (
    files: { path: string; content: string }[],
    newEnv = false,
  ) => {
    const joinedPaths = files
      .map((f) => f.path)
      .slice()
      .sort()
      .join("\n");
    return invoke<{ written: number; paths: string[] }>("agent_write_files", {
      files,
      newEnv: newEnv || null,
      approval: await mintApproval("agent_write_files", {
        path: joinedPaths,
        ...(newEnv && {
          new_env: true,
          contents: files.map((f) => `${f.path}\n${f.content}`),
        }),
      }),
    });
  },
  agentEditFile: async (
    path: string,
    oldString: string,
    newString: string,
    replaceAll?: boolean,
  ) =>
    invoke<EditResult>("agent_edit_file", {
      path,
      oldString,
      newString,
      replaceAll: replaceAll ?? null,
      approval: await mintApproval("agent_edit_file", { path }),
    }),
  agentFileExists: (path: string) =>
    invoke<ExistsResult>("agent_file_exists", { path }),
  // Read-only multi-read — no approval (same gate as agentReadFile, per file).
  agentReadFiles: (paths: string[]) =>
    invoke<MultiReadResult>("agent_read_files", { paths }),
  agentSearchFiles: (
    path: string,
    pattern: string,
    glob?: string,
    regex?: boolean,
    context?: number,
  ) =>
    invoke<SearchResult>("agent_search_files", {
      path,
      pattern,
      glob: glob ?? null,
      regex: regex ?? null,
      context: context ?? null,
    }),
  // Multi-file unified-diff apply. The approval token is bound to the exact
  // patch text (the same string the Rust `agent_apply_patch` binding hashes,
  // carried as the `text` payload field) so a swapped diff can't reuse it.
  agentApplyPatch: async (patch: string) =>
    invoke<ApplyPatchResult>("agent_apply_patch", {
      patch,
      approval: await mintApproval("agent_apply_patch", { text: patch }),
    }),
  agentMultiEdit: async (path: string, edits: EditOp[]) =>
    invoke<MultiEditResult>("agent_multi_edit", {
      path,
      edits,
      approval: await mintApproval("agent_multi_edit", { path }),
    }),

  // ── Extras: file ops + hash + diff + processes + undo ─────────────────
  //
  // Mutating ops go through the same `mint_tool_approval` gate as the
  // existing dangerous tools. Read-only ones (hash_file, diff_files,
  // list_processes, list_undo) don't need a token.
  agentMovePath: async (from: string, to: string, overwrite?: boolean) =>
    invoke<AgentFileOpResult>("agent_move_path", {
      from,
      to,
      overwrite: overwrite ?? null,
      approval: await mintApproval("agent_move_path", { from, to }),
    }),
  agentCopyPath: async (from: string, to: string, overwrite?: boolean) =>
    invoke<AgentFileOpResult>("agent_copy_path", {
      from,
      to,
      overwrite: overwrite ?? null,
      approval: await mintApproval("agent_copy_path", { from, to }),
    }),
  // `toTrash`: move it to the Trash instead of deleting it for good.
  agentDeletePath: async (path: string, recursive?: boolean, toTrash = false) =>
    invoke<{
      path: string;
      was_dir: boolean;
      undo: boolean;
      undo_note?: string;
    }>("agent_delete_path", {
      path,
      recursive: recursive ?? null,
      toTrash: toTrash || null,
      approval: await mintApproval("agent_delete_path", {
        path,
        to_trash: toTrash || undefined,
      }),
    }),
  agentMakeDir: async (path: string) =>
    invoke<{ path: string; created: boolean }>("agent_make_dir", {
      path,
      approval: await mintApproval("agent_make_dir", { path }),
    }),
  agentHashFile: (path: string, algorithm?: "sha256" | "sha512") =>
    invoke<{ algorithm: string; hex: string; size_bytes: number }>(
      "agent_hash_file",
      {
        path,
        algorithm: algorithm ?? null,
      },
    ),
  agentDiffFiles: (left: string, right: string) =>
    invoke<{ diff: string; identical: boolean }>("agent_diff_files", {
      left,
      right,
    }),
  agentListProcesses: (filter?: string) =>
    invoke<{
      rows: Array<{
        pid: number;
        ppid: number;
        cpu_pct: number;
        mem_mib: number;
        command: string;
      }>;
      injection_warning?: string;
    }>("agent_list_processes", { filter: filter ?? null }),
  /** The process and signal `agentKillProcess` would use; rejects when it
   *  would refuse. Sends nothing. */
  agentKillTarget: (pid: number, signal?: string) =>
    invoke<KillTarget>("agent_kill_target", { pid, signal: signal ?? null }),
  /** Signal process `pid`, the one that started at `started` (from
   *  `agentKillTarget`) and no later one with its id. */
  agentKillProcess: async (pid: number, signal: string, started: string) =>
    invoke<{ pid: number; signal: string; name: string }>("agent_kill_process", {
      pid,
      signal,
      started,
      approval: await mintApproval("agent_kill_process", { pid, signal, started }),
    }),
  agentListUndo: () =>
    invoke<
      Array<{
        /** What `agentUndoLast` is given to revert this entry. */
        id: number;
        path: string;
        kind: string;
        taken_at_ms: number;
        size_bytes: number;
        was_absent: boolean;
        folder: boolean;
        moved_from?: string;
      }>
    >("agent_list_undo"),
  /** Revert the newest undo entry when it is `expected` (an id from
   *  `agentListUndo`); refused when a newer change was recorded since. */
  agentUndoLast: async (expected: number) =>
    invoke<{
      path: string;
      kind: string;
      restored_bytes: number;
      was_absent: boolean;
      folder: boolean;
      restored_files: number;
      moved_from?: string;
      /** What the undo could not do, when it did only part of the change back. */
      note?: string;
    }>("agent_undo_last", {
      approval: await mintApproval("agent_undo_last"),
      expected,
    }),
  agentGitStatus: (path?: string) =>
    invoke<GitResult>("agent_git_status", { path: path ?? null }),
  agentGitDiff: (path?: string, staged?: boolean) =>
    invoke<GitResult>("agent_git_diff", {
      path: path ?? null,
      staged: staged ?? null,
    }),
  agentGitLog: (path?: string, limit?: number) =>
    invoke<GitResult>("agent_git_log", {
      path: path ?? null,
      limit: limit ?? null,
    }),
  agentGitShow: (reference: string, path?: string) =>
    invoke<GitResult>("agent_git_show", { reference, path: path ?? null }),
  agentGitBranches: (path?: string) =>
    invoke<GitResult>("agent_git_branches", { path: path ?? null }),
  agentGitCommit: async (message: string, path?: string) =>
    invoke<GitResult>("agent_git_commit", {
      message,
      path: path ?? null,
      approval: await mintApproval("agent_git_commit", { text: message, path }),
    }),
  // `localApp`: a person approved this address of a web app on this Mac.
  agentWebFetch: async (url: string, stayOnHost = false, localApp = false) =>
    invoke<WebFetchResult>("agent_web_fetch", {
      url,
      stayOnHost,
      localApp: localApp || null,
      approval: await mintApproval("agent_web_fetch", {
        url,
        local_app: localApp || undefined,
      }),
    }),
  agentWebSearch: async (query: string, n?: number) =>
    invoke<WebSearchResult>("agent_web_search", {
      query,
      n: n ?? null,
      approval: await mintApproval("agent_web_search", { text: query }),
    }),
  agentReadPdf: (path: string, limit?: number) =>
    invoke<PdfResult>("agent_read_pdf", { path, limit: limit ?? null }),
  agentScreenshot: async (outPath?: string) =>
    invoke<ScreenshotResult>("agent_screenshot", {
      outPath: outPath ?? null,
      approval: await mintApproval("agent_screenshot", { path: outPath }),
    }),

  /* ── Computer Use (gated macOS desktop control) ──────────────────────────
   * Each action mints an approval token bound to a canonical string the Rust
   * command reproduces verbatim (commands/agent.rs). Coordinates are ROUNDED
   * here so the same integers feed both the token binding and the invoke arg —
   * a float mismatch would otherwise reject the token. */

  /** Read-only Accessibility status. `prompt=true` triggers the macOS
   *  "open Accessibility settings" dialog when not yet granted. No approval. */
  agentCuCheckPermission: (prompt: boolean) =>
    invoke<boolean>("agent_cu_check_permission", { prompt }),
  agentCuScreenshot: async () =>
    invoke<CuScreenshotResult>("agent_cu_screenshot", {
      approval: await mintApproval("agent_cu_screenshot", {}),
    }),
  agentCuMove: async (x: number, y: number) => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    return invoke<unknown>("agent_cu_move", {
      x: xi,
      y: yi,
      approval: await mintApproval("agent_cu_move", { text: `${xi}|${yi}` }),
    });
  },
  agentCuClick: async (x: number, y: number, button: string, count: number) => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    const b = button === "right" || button === "middle" ? button : "left";
    const c = count === 2 ? 2 : 1;
    return invoke<unknown>("agent_cu_click", {
      x: xi,
      y: yi,
      button: b,
      count: c,
      approval: await mintApproval("agent_cu_click", {
        text: `${xi}|${yi}|${b}|${c}`,
      }),
    });
  },
  agentCuDrag: async (x1: number, y1: number, x2: number, y2: number) => {
    const a = Math.round(x1);
    const b = Math.round(y1);
    const c = Math.round(x2);
    const d = Math.round(y2);
    return invoke<unknown>("agent_cu_drag", {
      x1: a,
      y1: b,
      x2: c,
      y2: d,
      approval: await mintApproval("agent_cu_drag", { text: `${a}|${b}|${c}|${d}` }),
    });
  },
  agentCuScroll: async (x: number, y: number, dx: number, dy: number) => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    const dxi = Math.round(dx);
    const dyi = Math.round(dy);
    return invoke<unknown>("agent_cu_scroll", {
      x: xi,
      y: yi,
      dx: dxi,
      dy: dyi,
      approval: await mintApproval("agent_cu_scroll", {
        text: `${xi}|${yi}|${dxi}|${dyi}`,
      }),
    });
  },
  /** Type into app `target` (the pid the approval named); the token binds both. */
  agentCuType: async (text: string, target: number) =>
    invoke<unknown>("agent_cu_type", {
      text,
      target,
      approval: await mintApproval("agent_cu_type", { text: `${target}|${text}` }),
    }),
  /** Press keys in app `target` (the pid the approval named); the token binds both. */
  agentCuKey: async (keys: string, target: number) =>
    invoke<unknown>("agent_cu_key", {
      keys,
      target,
      approval: await mintApproval("agent_cu_key", { text: `${target}|${keys}` }),
    }),
  agentCuCursorPosition: () =>
    invoke<unknown>("agent_cu_cursor_position"),
  /** Read-only: the app typing and keys would go to, for the approval to name.
   *  Rejects with the reason when there is none. */
  agentCuInputTarget: () => invoke<CuInputApp>("agent_cu_input_target"),
  /** Read-only: the app a click at each screenshot point reaches. Rejects
   *  when input may not be sent or a Froglips window that does not step
   *  aside is the front one at a point; with `drag`, the two points are a drag's ends and its whole path is checked. */
  agentCuPointOwners: (points: [number, number][], drag = false) =>
    invoke<string[]>("agent_cu_point_owners", {
      points: points.map(([x, y]) => [Math.round(x), Math.round(y)]),
      drag,
    }),

  /* ── Messaging gateway (run the agent over chat platforms; v1 Telegram) ──
   * Bot token stored Keychain-side via messagingSetToken; the renderer never
   * holds it. The gateway long-polls in Rust + emits "messaging://inbound";
   * the frontend hook runs the agent (safe-tools-only) + replies via
   * messagingSend. */
  messagingSetToken: (channel: string, token: string) =>
    invoke<void>("messaging_set_token", { channel, token }),
  messagingHasToken: (channel: string) =>
    invoke<boolean>("messaging_has_token", { channel }),
  messagingValidate: (channel: string) =>
    invoke<string>("messaging_validate", { channel }),
  messagingStart: (channel: string) =>
    invoke<void>("messaging_start", { channel }),
  messagingStop: (channel: string) =>
    invoke<void>("messaging_stop", { channel }),
  messagingStatus: () => invoke<GatewayStatus[]>("messaging_status"),
  /** Answers the inbound message `replyTo` from `sender`; the reply is
   *  refused if that sender or the channel was removed meanwhile, or the
   *  message no longer qualifies for an answer there. */
  messagingSend: (
    channel: string,
    target: string,
    sender: string,
    replyTo: string,
    text: string,
  ) => invoke<void>("messaging_send", { channel, target, sender, replyTo, text }),

  agentClipboardGet: async () =>
    invoke<string>("agent_clipboard_get", {
      approval: await mintApproval("agent_clipboard_get", {}),
    }),
  agentClipboardSet: async (text: string) =>
    invoke<void>("agent_clipboard_set", {
      text,
      approval: await mintApproval("agent_clipboard_set", { text }),
    }),
  /** Starts the app named `name`; returns the bundle it started. */
  agentOpenApp: async (name: string) =>
    invoke<string>("agent_open_app", {
      name,
      approval: await mintApproval("agent_open_app", { bundle_id: name }),
    }),
  /** Show the user a finished file, or a web app running on this Mac. */
  agentOpenResult: async (target: { path?: string; url?: string }) =>
    invoke<{ opened: string; with: string }>("agent_open_result", {
      path: target.path ?? null,
      url: target.url ?? null,
      approval: await mintApproval("agent_open_result", target),
    }),
  /** Which bundle `agentOpenApp(name)` would start, and who signed it.
   *  Starts nothing. */
  agentResolveApp: (name: string) =>
    invoke<{ path: string; signer: string | null }>("agent_resolve_app", { name }),
  agentShowNotification: async (title: string, body: string) =>
    invoke<void>("agent_show_notification", {
      title,
      body,
      // Binding uses title + body as independent length-prefixed fields
      //.
      approval: await mintApproval("agent_show_notification", { title, body }),
    }),
  /** Which file a citation path really is (links followed). Opens nothing. */
  agentResolveOpenTarget: (path: string) =>
    invoke<{ path: string; redirected: boolean }>(
      "agent_resolve_open_target",
      { path },
    ),
  agentOpenPathInEditor: async (path: string, line?: number) =>
    invoke<string>("agent_open_path_in_editor", {
      path,
      line: line ?? null,
      approval: await mintApproval("agent_open_path_in_editor", { path }),
    }),
  agentApplescriptRun: async (
    script: string,
    allowUnsandboxed?: boolean,
    reach: WriteReach = {},
  ) =>
    invoke<ShellResult>("agent_applescript_run", {
      script,
      allowUnsandboxed: allowUnsandboxed ?? null,
      asked: reach.asked === true || null,
      fullAccess: reach.fullAccess === true || null,
      // Payload-bind the script body.
      approval: await mintApproval("agent_applescript_run", {
        script,
        unsandboxed: allowUnsandboxed === true || undefined,
        asked: reach.asked === true || undefined,
        full_access: reach.fullAccess === true || undefined,
      }),
    }),
  agentCallApi: async (input: {
    api: string;
    method: string;
    path: string;
    query?: Record<string, string>;
    headers?: Record<string, string>;
    body?: string;
    timeout_secs?: number;
    stay_on_host?: boolean;
  }) =>
    invoke<HttpResp>("agent_call_api", {
      input,
      // Bound to the whole request, as the Rust side recomputes it.
      approval: await mintApproval("agent_call_api", {
        url: `${input.api}|${input.path}`,
        method: input.method,
        headers: input.headers,
        query: input.query,
        body: input.body,
      }),
    }),
  agentHttpRequest: async (input: HttpReqInput) =>
    invoke<HttpResp>("agent_http_request", {
      input,
      approval: await mintApproval("agent_http_request", {
        url: input.url,
        method: input.method,
        headers: input.headers ?? undefined,
        body: input.body ?? undefined,
      }),
    }),
  agentFindDefinition: (symbol: string, path?: string) =>
    invoke<SearchResult>("agent_find_definition", {
      symbol,
      path: path ?? null,
    }),
  agentFindReferences: (symbol: string, path?: string) =>
    invoke<SearchResult>("agent_find_references", {
      symbol,
      path: path ?? null,
    }),
  agentFormatCode: async (path: string) =>
    invoke<FormatResult>("agent_format_code", {
      path,
      approval: await mintApproval("agent_format_code", { path }),
    }),

  /** The program an agent's command started that has a window over an
   *  approval request, or null. The request's place is given as parts (0 to 1)
   *  of the page. */
  agentRequestCover: (left: number, top: number, width: number, height: number) =>
    invoke<RequestCover | null>("agent_request_cover", { left, top, width, height }),
  /** Stop the program `agentRequestCover` named; false when it is not one an
   *  agent's command started. */
  agentStopCover: (pid: number) => invoke<boolean>("agent_stop_cover", { pid }),

  // Browser automation
  agentBrowserNavigate: async (url: string, stayOnHost = false, localApp = false) =>
    invoke<BrowserNavigateResult>("agent_browser_navigate", {
      url,
      stayOnHost,
      localApp: localApp || null,
      approval: await mintApproval("agent_browser_navigate", {
        url,
        local_app: localApp || undefined,
      }),
    }),
  // Each interactive browser action is approval-
  // gated and bound to the target selector / value. Previously only
  // navigate gated; the rest rode the post-navigate session.
  /** The address of the page open in the browser tool; null when none is. */
  agentBrowserPage: () => invoke<string | null>("agent_browser_page"),
  // `page` is the page the call is for. When the tab is on another site by
  // then, the native side types and clicks nothing.
  agentBrowserClick: async (selector: string, page: string, stayOnHost = false) =>
    invoke<BrowserOkResult>("agent_browser_click", {
      selector,
      page,
      stayOnHost,
      approval: await mintApproval("agent_browser_click", { text: selector, url: page }),
    }),
  agentBrowserFill: async (
    selector: string,
    value: string,
    page: string,
    stayOnHost = false,
  ) =>
    invoke<BrowserOkResult>("agent_browser_fill", {
      selector,
      value,
      page,
      stayOnHost,
      approval: await mintApproval("agent_browser_fill", {
        text: selector,
        body: value,
        url: page,
      }),
    }),
  agentBrowserScreenshot: async () =>
    invoke<BrowserScreenshotResult>("agent_browser_screenshot", {
      approval: await mintApproval("agent_browser_screenshot"),
    }),
  agentBrowserGetText: async (selector?: string) =>
    invoke<BrowserTextResult>("agent_browser_get_text", {
      selector: selector ?? null,
      approval: await mintApproval("agent_browser_get_text", {
        text: selector ?? "",
      }),
    }),
  agentBrowserClose: async () =>
    invoke<BrowserOkResult>("agent_browser_close", {
      approval: await mintApproval("agent_browser_close"),
    }),

  // Filesystem watcher
  agentWatchPath: async (path: string, glob?: string, debounceMs?: number) =>
    invoke<WatchHandle>("agent_watch_path", {
      path,
      glob: glob ?? null,
      debounceMs: debounceMs ?? null,
      approval: await mintApproval("agent_watch_path", { path }),
    }),
  agentListWatches: () => invoke<WatchInfo[]>("agent_list_watches"),
  agentPollWatch: (id: string, sinceMs?: number, maxEvents?: number) =>
    invoke<WatchPoll>("agent_poll_watch", {
      id,
      sinceMs: sinceMs ?? null,
      maxEvents: maxEvents ?? null,
    }),
  agentStopWatch: async (id: string) =>
    invoke<void>("agent_stop_watch", {
      id,
      approval: await mintApproval("agent_stop_watch", { text: id }),
    }),

  // Task queue. task_create runs `sh -c` like agent_run_shell, so it goes
  // through the same command-bound approval gate.
  // `asked`: a person approved this exact command in the dialog (bound into
  // the token, as for agent_run_shell). `granted`: what they let it use besides.
  // `fullAccess`: the run has Full access.
  taskCreate: async (
    command: string,
    cwd?: string,
    asked?: boolean,
    granted: Granted = {},
    fullAccess?: boolean,
  ) =>
    invoke<TaskInfo>("task_create", {
      command,
      cwd: cwd ?? null,
      asked: asked === true || null,
      useOllama: granted.ollama === true || null,
      useMac: granted.mac === true || null,
      fullAccess: fullAccess === true || null,
      approval: await mintApproval("task_create", {
        command,
        asked: asked === true || undefined,
        use_ollama: granted.ollama === true || undefined,
        use_mac: granted.mac === true || undefined,
        full_access: fullAccess === true || undefined,
      }),
    }),
  taskStatus: (id: string) => invoke<TaskInfo>("task_status", { id }),
  taskList: () => invoke<TaskInfo[]>("task_list"),
  taskCancel: async (id: string) =>
    invoke<void>("task_cancel", {
      id,
      approval: await mintApproval("task_cancel", { text: id }),
    }),

  // ask_user
  agentAskUser: (id: string, question: string, hint?: string) =>
    invoke<string>("agent_ask_user", { id, question, hint: hint ?? null }),
  agentAskUserReply: (id: string, answer: string) =>
    invoke<void>("agent_ask_user_reply", { id, answer }),
  agentAskUserCancel: (id: string) =>
    invoke<void>("agent_ask_user_cancel", { id }),
  agentClassifyShell: (command: string) =>
    invoke<string>("agent_classify_shell", { command }),
  agentClassifyApplescript: (script: string) =>
    invoke<string>("agent_classify_applescript", { script }),
  /** Why a call asks although Full access is on; null when it runs. */
  agentFullAccessStop: (kind: string, text: string, language?: string) =>
    invoke<string | null>("agent_full_access_stop", {
      kind,
      text,
      language: language ?? null,
    }),
  /** Whether a command only reads in the workspace (see ShellOpts.read_only). */
  agentShellReadsOnly: (command: string, cwd?: string) =>
    invoke<boolean>("agent_shell_reads_only", { command, cwd: cwd ?? null }),
  agentClassifyHttp: (method: string, hasAuth: boolean) =>
    invoke<string>("agent_classify_http", { method, hasAuth }),
  agentSetWorkspace: (path: string | null) =>
    invoke<string | null>("agent_set_workspace", { path }),
  agentGetWorkspace: () => invoke<string | null>("agent_get_workspace"),
  /** Like `agentGetWorkspace`, but tells "no folder chosen" apart from "the
   *  chosen folder is unavailable". */
  agentWorkspaceStatus: () =>
    invoke<WorkspaceStatus>("agent_workspace_status"),
  /** Register an agent run for page load `page`. The workspace cannot change
   *  until the returned token is passed to `agentRunEnd`. Use `withRunLease`
   *  (run-lease.ts). */
  agentRunBegin: (page: string) =>
    invoke<RunLease>("agent_run_begin", { page }),
  agentRunEnd: (token: string) => invoke<boolean>("agent_run_end", { token }),
  /** Drop runs that earlier page loads of THIS window left behind (reload /
   *  crash); runs of `page` are kept. Returns the number cleared. */
  agentRunReset: (page: string) => invoke<number>("agent_run_reset", { page }),

  // Multi-window: detached per-conversation windows
  openConversationWindow: (conversationId: number, title?: string | null) =>
    invoke<string>("open_conversation_window", {
      conversationId,
      title: title ?? null,
    }),

  // Per-project policy (`.froglips/policy.json`)
  policyLoad: (cwd: string) =>
    invoke<ProjectPolicy | null>("policy_load", { cwd }),

  // Settings
  settingsGet: () => invoke<AppSettings>("settings_get"),
  settingsSet: (patch: Partial<AppSettings>) =>
    invoke<AppSettings>("settings_set", { patch }),
  // Proxy status for the Privacy panel (reachable is null when no proxy is set).
  webProxyStatus: () => invoke<ProxyStatus>("web_proxy_status"),
  // Lets connections leave this Mac again after the proxy choice was saved.
  webProxyResume: () => invoke<void>("web_proxy_resume"),

  // First-run setup wizard
  setupCompleteGet: () => invoke<boolean>("setup_complete_get"),
  setupCompleteSet: (value: boolean) =>
    invoke<void>("setup_complete_set", { value }),
  mlxProbe: () => invoke<boolean>("mlx_probe"),
  ollamaStatus: () => invoke<"running" | "stopped" | "absent">("ollama_status"),
  ollamaServiceStatus: () =>
    invoke<OllamaServiceStatus>("ollama_service_status"),
  /** Rejects with the reason when the program on Ollama's port is not the
   *  Ollama Froglips trusts; resolves when it is or when nothing listens. */
  ollamaListenerCheck: () => invoke<void>("ollama_listener_check"),

  // MCP (Model Context Protocol)
  mcpStartServer: async (
    name: string,
    command: string,
    args?: string[],
    env?: Record<string, string>,
    envFiles?: string[],
  ) => {
    // mcp_start_server spawns an arbitrary subprocess with
    // arbitrary args + env — full user-level RCE if abused. Bind the
    // approval to (command + args + sorted env keys). The Rust side
    // recomputes the same canonical string and refuses a mismatched token.
    // The native confirmation Rust then shows covers every variable value
    // too, so a changed value is asked about again.
    const mcpArgs = args ?? [];
    const envKeys = env ? Object.keys(env).slice().sort() : [];
    const approval = await mintApproval("mcp_start_server", {
      mcp_command: command,
      mcp_args: mcpArgs,
      mcp_env_keys: envKeys,
    });
    return invoke<McpToolDescriptor[]>("mcp_start_server", {
      name,
      command,
      args: args ?? null,
      env: env ?? null,
      envFiles: envFiles && envFiles.length > 0 ? envFiles : null,
      approval,
    });
  },
  // Connect a remote (streamable-HTTP) MCP server. Reuses the
  // `mcp_start_server` approval binding with the endpoint URL standing in for
  // the command (empty args/env). A pasted token is stored in the Keychain by
  // Rust, bound to the URL's origin, once the connection succeeds.
  mcpStartRemoteServer: async (name: string, url: string, token?: string) => {
    const approval = await mintApproval("mcp_start_server", {
      mcp_command: url,
      mcp_args: [],
      mcp_env_keys: [],
    });
    return invoke<McpToolDescriptor[]>("mcp_start_remote_server", {
      name,
      url,
      token: token && token.trim() ? token.trim() : null,
      approval,
    });
  },
  // One-click OAuth: opens the system browser, runs discovery + PKCE, persists
  // the token, and starts the server. Same approval binding as the remote start.
  mcpOauthConnect: async (name: string, url: string) => {
    const approval = await mintApproval("mcp_start_server", {
      mcp_command: url,
      mcp_args: [],
      mcp_env_keys: [],
    });
    return invoke<McpToolDescriptor[]>("mcp_oauth_connect", {
      name,
      url,
      approval,
    });
  },
  // What a saved token would do when connecting `name` to `url` (a token is
  // only ever sent to the server it was saved for).
  mcpRemoteTokenStatus: (name: string, url: string) =>
    invoke<McpTokenStatus>("mcp_remote_token_status", { name, url }),
  // Stop a server and delete every credential stored for it.
  mcpRemoveServer: (name: string) =>
    invoke<void>("mcp_remove_server", { name }),
  mcpRegistrySearch: (query: string, cursor: string | null) =>
    invoke<McpRegistryPage>("mcp_registry_search", { query, cursor }),
  mcpStopServer: (name: string) => invoke<void>("mcp_stop_server", { name }),
  mcpListServers: () => invoke<McpServerInfo[]>("mcp_list_servers"),
  mcpListTools: (name: string) =>
    invoke<McpToolDescriptor[]>("mcp_list_tools", { name }),
  // A server's full current tool list (descriptions + schemas) and whether it
  // is the list the user accepted.
  mcpReviewTools: (name: string) =>
    invoke<McpToolReview>("mcp_review_tools", { name }),
  // Accept the reviewed list; `hash` must still match the server's list.
  mcpAcceptTools: (name: string, hash: string) =>
    invoke<void>("mcp_accept_tools", { name, hash }),
  mcpCallTool: async (
    server: string,
    tool: string,
    args: Record<string, unknown>,
  ) =>
    invoke<string>("mcp_call_tool", {
      server,
      tool,
      args,
      approval: await mintApproval("mcp_call_tool", {
        mcp_server: server,
        mcp_tool: tool,
      }),
    }),
  mcpServerStderr: (name: string) =>
    invoke<string | null>("mcp_server_stderr", { name }),

  // RAG (project knowledge)
  ragIngestFolder: (name: string, root: string, glob?: string) =>
    invoke<RagIngestReport>("rag_ingest_folder", {
      name,
      root,
      glob: glob ?? null,
    }),
  ragSearch: (corpusName: string, query: string, topK?: number) =>
    invoke<RagHit[]>("rag_search", {
      corpusName,
      query,
      topK: topK ?? null,
    }),
  ragListCorpora: () => invoke<RagCorpusInfo[]>("rag_list_corpora"),
  ragCorpusStale: (name: string) => invoke<boolean>("rag_corpus_stale", { name }),
  ragDeleteCorpus: (name: string) =>
    invoke<void>("rag_delete_corpus", { name }),
  /**
   * Open a RAG hit's source file in the user's default app (LaunchServices,
   * no shell). Pass the corpus name plus the hit's stored relative `path`
   * (`RagHit.path`); the backend reconstructs the absolute path from the
   * corpus's own recorded root and refuses anything escaping it. Byte-range
   * jump is not honored — this opens the file, not the exact chunk.
   */
  ragOpenHit: (corpusName: string, relPath: string) =>
    invoke<void>("rag_open_hit", { corpusName, relPath }),

  // Agent audit log
  agentAuditRecord: (entry: AgentAuditEntry) =>
    invoke<void>("agent_audit_record", { entry }),
  agentAuditList: (filter?: AgentAuditFilter) =>
    invoke<AgentAuditRow[]>("agent_audit_list", { filter: filter ?? null }),
  agentAuditPurge: (days: number) =>
    invoke<number>("agent_audit_purge", { days }),
  agentAuditStats: () => invoke<AgentAuditStats>("agent_audit_stats"),

  // Per-session metrics + dashboard summary
  agentSessionMetricsRecord: (entry: AgentSessionMetricsEntry) =>
    invoke<void>("agent_session_metrics_record", { entry }),
  agentDashboardSummary: (filter?: AgentAuditFilter) =>
    invoke<DashboardSummary>("agent_dashboard_summary", {
      filter: filter ?? null,
    }),

  // Native inference (alpha)
  nativeSupported: () => invoke<boolean>("native_supported"),
  nativeLoadModel: (modelId: string) =>
    invoke<void>("native_load_model", { modelId }),
  nativeUnloadModel: () => invoke<void>("native_unload_model"),
  nativeCurrentModel: () => invoke<string | null>("native_current_model"),
  nativeChatStream: (args: {
    op_id: string;
    messages: {
      role: string;
      content: string;
      tool_calls?: unknown;
      tool_call_id?: string;
      name?: string;
    }[];
    temperature?: number;
    top_p?: number;
    max_tokens?: number;
    tools?: Record<string, unknown>[];
  }) => invoke<string>("native_chat_stream", { args }),

  /** Cancel an in-flight native chat stream by op_id. Best-effort; resolves
   *  true if a stream was actually pending. */
  nativeCancelChat: (opId: string) =>
    invoke<boolean>("native_cancel", { opId }),

  /**
   * Stream a chat completion from a custom OpenAI-compatible cloud backend.
   * The Rust side resolves base_url + model + the Keychain API key from
   * `backend_id`; only the id crosses IPC. Deltas arrive via
   * `custom-chunk:{op_id}` events (see `custom-client.ts`); the promise
   * resolves when generation completes.
   */
  customChatStream: (args: {
    op_id: string;
    backend_id: string;
    messages: { role: string; content: string }[];
    /** Per-call model override — required for the OpenRouter built-in
     *  (one backend, any catalogue model); optional for user backends. */
    model?: string;
    temperature?: number;
    top_p?: number;
    max_tokens?: number;
  }) =>
    invoke<void>("custom_chat_stream", {
      opId: args.op_id,
      backendId: args.backend_id,
      messages: args.messages,
      model: args.model,
      params: {
        temperature: args.temperature,
        top_p: args.top_p,
        max_tokens: args.max_tokens,
      },
    }),

  /**
   * Stream a TOOL-CALLING chat completion from a custom/OpenRouter backend
   * (agent loop + Flows). Same Keychain/SSRF posture as `customChatStream`;
   * `tools` carries the OpenAI tool schemas and `messages` carries the full
   * OpenAI shape (assistant `tool_calls` + `role:"tool"` results). Tool-call
   * deltas arrive via `custom-toolcall:{op_id}` events (see `custom-client.ts`).
   */
  customChatStreamTools: (args: {
    op_id: string;
    backend_id: string;
    /** Full OpenAI-shape messages (already serialized by `toOpenAiMessages`). */
    messages: unknown[];
    /** OpenAI tool/function schemas. */
    tools: unknown[];
    /** Per-call model override (required for the OpenRouter built-in). */
    model?: string;
    temperature?: number;
    top_p?: number;
    max_tokens?: number;
  }) =>
    invoke<void>("custom_chat_stream_tools", {
      opId: args.op_id,
      backendId: args.backend_id,
      messages: args.messages,
      model: args.model,
      params: {
        temperature: args.temperature,
        top_p: args.top_p,
        max_tokens: args.max_tokens,
        tools: args.tools,
      },
    }),

  /** Cancel an in-flight custom/OpenRouter chat stream by op_id. Best-effort;
   *  resolves true if a stream was actually pending. */
  customCancel: (opId: string) => invoke<boolean>("custom_cancel", { opId }),

  /** Live OpenRouter model catalogue (no key needed to list). */
  openrouterListModels: () =>
    invoke<
      {
        id: string;
        name: string;
        context_length: number;
        prompt_price: string;
        completion_price: string;
        vision: boolean;
        audio: boolean;
        tools: boolean;
        reasoning: boolean;
        description: string;
        moderated: boolean;
        max_output: number;
      }[]
    >("openrouter_list_models"),
  /** Store (or clear, on "") the OpenRouter API key in the Keychain. */
  openrouterSetKey: (key: string) =>
    invoke<void>("openrouter_set_key", { key }),
  /** Whether an OpenRouter key is configured (never returns the key). */
  openrouterHasKey: () => invoke<boolean>("openrouter_has_key"),

  // GGUF file picker (Phase 3 — see docs/research/llamacpp-backend.md).
  // `native_download_gguf` streams one quant from HF and emits
  // `gguf-download-progress` events while it runs; the caller wires up
  // those events via the Tauri `listen` API at call sites.
  agentNativeDownloadGguf: (repoId: string, filename: string) =>
    invoke<string>("native_download_gguf", { repo: repoId, filename }),
  nativeListGgufFiles: () => invoke<GgufFile[]>("native_list_gguf_files"),
  nativeDeleteGguf: (repoId: string, filename: string) =>
    invoke<void>("native_delete_gguf", { repo: repoId, filename }),

  // Workflows (agent orchestration). The backend stores the canvas graph as a
  // JSON string (`graph_json`); callers convert via `parseWorkflow` /
  // `serializeWorkflowGraph` from `../types`. `workflowSave` upserts — pass
  // `null` for `id` to create — and returns the row id. `workflowRunRecord`
  // persists one execution summary and returns its run id.
  workflowList: () => invoke<RawWorkflow[]>("workflow_list"),
  workflowGet: (id: number) =>
    invoke<RawWorkflow | null>("workflow_get", { id }),
  workflowTriggerTaken: (workflowId: number, cardId: string, firedAt: number) =>
    invoke<void>("workflow_trigger_taken", { workflowId, cardId, firedAt }),
  workflowSave: (id: number | null, name: string, graphJson: string) =>
    invoke<number>("workflow_save", { id, name, graphJson }),
  workflowDelete: (id: number) => invoke<void>("workflow_delete", { id }),
  workflowRunRecord: (
    workflowId: number,
    status: string,
    resultsJson: string,
  ) =>
    invoke<number>("workflow_run_record", { workflowId, status, resultsJson }),

  // ── Roundtable outcomes (persisted transcripts) ──
  // `tableId` = the SavedTable id the run came from (null = ad-hoc). The
  // transcript blob is JSON: { config, turns, totals, endReason, completedAt }.
  roundtableRunSave: (
    tableId: string | null,
    name: string,
    topic: string,
    turns: number,
    transcriptJson: string,
  ) =>
    invoke<number>("roundtable_run_save", {
      tableId,
      name,
      topic,
      turns,
      transcriptJson,
    }),
  roundtableRunList: (tableId: string | null) =>
    invoke<RoundtableRunSummary[]>("roundtable_run_list", { tableId }),
  roundtableRunGet: (id: number) =>
    invoke<RoundtableRun>("roundtable_run_get", { id }),
  roundtableRunDelete: (id: number) =>
    invoke<void>("roundtable_run_delete", { id }),
  /** Write exported transcript content (markdown/json) to a chosen path. */
  roundtableSaveFile: (destPath: string, content: string) =>
    invoke<void>("roundtable_save_file", { destPath, content }),
  /** The persisted runs of a workflow, most recent first (capped natively). */
  workflowRunsList: (workflowId: number) =>
    invoke<WorkflowRunRecord[]>("workflow_runs_list", { workflowId }),

  // Workflow skills (procedural memory). One skill = a named, replayable
  // sequence of tool calls scoped to a workflow. Save after a successful
  // run via `workflow_skill_save`; replay via the `workflow_invoke_skill`
  // agent tool. The Rust side enforces the same forbidden-tools list the
  // dispatch layer rejects at save time, so the round-trip is safe even
  // if a client forgets the client-side check.
  workflowSkillSave: (
    workflowId: number,
    name: string,
    description: string,
    stepsJson: string,
    overwrite = false,
  ) =>
    invoke<number>("workflow_skill_save", {
      workflowId,
      name,
      description,
      stepsJson,
      overwrite,
    }),
  workflowSkillList: (workflowId: number) =>
    invoke<SkillSummary[]>("workflow_skill_list", { workflowId }),
  workflowSkillGet: (workflowId: number, name: string) =>
    invoke<SkillFull | null>("workflow_skill_get", { workflowId, name }),
  workflowSkillDelete: (workflowId: number, name: string) =>
    invoke<void>("workflow_skill_delete", { workflowId, name }),
  workflowSkillRecordInvocation: (workflowId: number, name: string) =>
    invoke<void>("workflow_skill_record_invocation", { workflowId, name }),

  // Claude Skills (Anthropic-format imported skills). One Claude Skill =
  // a folder containing a SKILL.md file (Anthropic's published format).
  // Imported into the global library so chat-mode agents can mount it on
  // demand via `list_claude_skills()` / `load_claude_skill(name)`. The
  // Rust side handles folder-walking, SKILL.md parsing, and storage in
  // the `claude_skills` SQLite table.
  //
  // Feature-detected: `"claudeSkillList" in api` should return true once
  // the Rust commands ship. Until then the panel renders an unavailable
  // hint instead of crashing on an invoke that resolves to a missing
  // handler. `claudeSkillImport` returns the full row so the caller can
  // refresh local state; on `kind: name_collision` it throws an error
  // whose string contains the marker the panel parses to trigger the
  // overwrite confirm flow.
  claudeSkillImport: (
    folderPath: string,
    overwrite?: boolean,
    expected?: { sha256?: string; name?: string },
  ) =>
    invoke<ClaudeSkillRow>("claude_skill_import", {
      folderPath,
      overwrite: overwrite ?? false,
      expectedSha256: expected?.sha256 ?? null,
      expectedName: expected?.name ?? null,
    }),
  /** Parse a skill folder for review (and the stored copy it would replace). */
  claudeSkillPreview: (folderPath: string) =>
    invoke<ClaudeSkillPreview>("claude_skill_preview", { folderPath }),
  claudeSkillList: (enabledOnly?: boolean) =>
    invoke<ClaudeSkillSummary[]>("claude_skill_list", {
      enabledOnly: enabledOnly ?? null,
    }),
  claudeSkillGet: (name: string) =>
    invoke<ClaudeSkillRow | null>("claude_skill_get", { name }),
  claudeSkillSetEnabled: (name: string, enabled: boolean) =>
    invoke<void>("claude_skill_set_enabled", { name, enabled }),
  claudeSkillSetPinned: (name: string, pinned: boolean) =>
    invoke<void>("claude_skill_set_pinned", { name, pinned }),
  /* ── DB/storage maintenance (WS4) ── */
  /** Cheap read-only storage stats (db/wal/archive bytes + row counts). */
  dbMaintenanceStats: () => invoke<MaintenanceStats>("db_maintenance_stats"),
  /** Run the SAFE phases now (caps + archive + reclaim). Never VACUUMs. */
  dbMaintenanceRun: () => invoke<MaintenanceReport>("db_maintenance_run"),
  /** Explicit heavy reclaim: safe phases + a full VACUUM. */
  dbMaintenanceVacuum: () => invoke<MaintenanceReport>("db_maintenance_vacuum"),
};
