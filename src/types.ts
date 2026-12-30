export interface ModelEntry {
  id: string;
  size_bytes: number;
  backend: "mlx" | "ollama" | "native";
  /** Ollama: whether the model runs on a remote host (Ollama cloud); absent
   *  when neither the daemon nor its stored manifest could tell. */
  remote?: boolean;
}

/** Live host-machine facts from the `system_info` command (sysctl). */
export interface SystemInfo {
  total_ram_gb: number;
  physical_cores: number;
  performance_cores: number;
  cpu_brand: string;
  /** iogpu.wired_limit_mb — 0 = macOS default (~75% RAM Metal cap). */
  wired_limit_mb?: number;
}

/** Cached `SystemInfo` + the unix-seconds time it was detected (stored in
 *  settings; re-detected when absent or older than a week). */
export interface HardwareProfile extends SystemInfo {
  detected_at: number;
}

export interface AllModels {
  /** Models the built-in engine can load; they are in `mlx` too. */
  native?: ModelEntry[];
  mlx: ModelEntry[];
  ollama: ModelEntry[];
  mlx_error?: string | null;
  ollama_error?: string | null;
}

/* ── GGUF file picker (Phase 3 of cross-platform Native rollout) ────── */

/**
 * One locally-cached `.gguf` quant. Returned by `native_list_gguf_files` and
 * surfaced in the "GGUF files" section of ModelBrowser. The built-in engine
 * cannot open them; `path` is for other programs.
 */
export interface GgufFile {
  repo: string;
  filename: string;
  path: string;
  size_bytes: number;
  /** Unix mtime in seconds (newest-first sort in the UI). */
  mtime: number;
}

/**
 * Payload of the `gguf-download-progress` Tauri event. Emitted at ~10 Hz by
 * `native_download_gguf`. `total_bytes` is `0` until the first chunk lands
 * (HF sometimes doesn't surface Content-Length immediately on resume).
 */
export interface GgufDownloadProgress {
  repo: string;
  filename: string;
  bytes_downloaded: number;
  total_bytes: number;
}

/** Live progress for an `ollama pull`, emitted as `ollama-pull-progress`. */
export interface OllamaPullProgress {
  /** Model id being pulled (matches the pull arg). */
  name: string;
  /** ANSI-stripped status line, e.g. "pulling f5ee… 24% · 5.7 GB/23 GB · 126 MB/s · 2m24s". */
  status: string;
  /** Parsed percent 0–100, or null for non-percentage frames (manifest, verify…). */
  percent: number | null;
}

export interface ServerStatus {
  running: boolean;
  ready: boolean;
  model: string | null;
  backend: string | null;
  host: string;
  port: number;
  last_error?: string | null;
}

/** Status of the managed `llmpm serve` process (OpenAI-compatible local API). */
export interface LlmpmServeStatus {
  serving: boolean;
  repo: string | null;
  port: number | null;
  /** `http://127.0.0.1:<port>` when serving — register as a custom backend. */
  base_url: string | null;
}

export interface Conversation {
  id: number;
  title: string;
  model: string | null;
  created_at: number;
  /** Source conversation id when this conv was forked from another. */
  parent_conv_id?: number | null;
  /** Cutoff message id from the parent — messages with id ≤ this were copied. */
  parent_message_id?: number | null;
  /**
   * Per-conversation model parameter overrides, stored as a raw JSON string
   * (the literal SQLite column). Parse with `parseConversationParams`.
   * Shape: `{ temperature, top_p, max_tokens, system_prompt }`.
   */
  params?: string | null;
  /** Pinned conversations sort to the top of the sidebar. */
  pinned?: boolean | null;
  /** User tags as a raw JSON array string (e.g. `["work","urgent"]`). */
  tags?: string | null;
}

/** One match returned by `search_messages` — a conversation id + snippet. */
export interface MessageSearchHit {
  conversation_id: number;
  snippet: string;
}

/**
 * Decoded per-conversation model parameters. Every field is nullable —
 * `null` means "use the backend default", matching today's behaviour.
 */
export interface ConversationParams {
  temperature: number | null;
  top_p: number | null;
  max_tokens: number | null;
  system_prompt: string | null;
  /** System prompt that arrived with an imported conversation. Held, never
   *  sent, until the user accepts it in the params panel. */
  imported_system_prompt?: string | null;
}

/** Recursive fork tree, returned by `conversationForkTree`. */
export interface ForkTree {
  id: number;
  title: string;
  created_at: number;
  parent_conv_id?: number | null;
  parent_message_id?: number | null;
  children: ForkTree[];
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: Record<string, unknown> | string;
  };
}

/**
 * Image attachment carried alongside a user message for vision-capable models.
 *
 * - `base64` is the *raw* base64 payload (no `data:` URI prefix). Ollama wants
 *   the bare string in its `images: []` array; the OpenAI-style backends
 *   (MLX, mistralrs) wrap it back into a `data:` URL at send time.
 * - We re-encode every drop to PNG via Canvas to strip EXIF (privacy) before
 *   base64-ing, so `mime` is always `image/png` for newly attached images but
 *   may be other types for images round-tripped from older sessions.
 */
export interface ChatImage {
  base64: string;
  mime: string;
  filename?: string;
  size_bytes: number;
}

export interface Message {
  id?: number;
  conversation_id: number;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  created_at?: number;
  model?: string | null;
  /** Client-side stable key for messages not yet persisted. Set on creation. */
  _tmpKey?: string;
  /** Tool calls emitted by the model (agent mode only). */
  tool_calls?: ToolCall[];
  /** Matches the tool_call id this result is for (agent mode only). */
  tool_call_id?: string;
  /** Display name of the tool that produced this result (agent mode only). */
  tool_name?: string;
  /** Image attachments (vision-capable models only). Persisted as JSON. */
  images?: ChatImage[];
  /** User messages: what in the text the user did not type. Assistant
   *  messages: whether the reply's context held outside content. Persisted as
   *  JSON. Rows imported from a backup carry one whatever their role. */
  provenance?: MessageProvenance;
}

/** What a user message held that the user did not type, recorded at send. */
export interface MessageProvenance {
  /** The message holds text pasted or dropped into a chat box. */
  pasted?: boolean;
  /** The row came from an imported backup file: none of it was typed or
   *  produced in this app. */
  imported?: boolean;
  /** Sites that appeared in pasted or attached text; they are not named by the user. */
  outsideHosts?: string[];
  /** No site in the message counts as named (too many to list, or unknown). */
  allOutside?: boolean;
  /** Assistant messages: the context the reply was written from held content
   *  the user did not type (tool output, files, pages, document excerpts), so
   *  the reply may repeat it. */
  outsideContext?: boolean;
}

export interface DirEntry {
  name: string;
  kind: "file" | "dir" | "symlink";
  size?: number;
}

export interface DirListing {
  entries: DirEntry[];
  truncated: boolean;
  /** Present only when an entry name contains prompt-injection patterns; a
   *  DATA-only warning surfaced to the model (names are never mutated). */
  injection_warning?: string;
}

export interface ReadResult {
  content: string;
  bytes_read: number;
  total_bytes: number;
  truncated: boolean;
  binary: boolean;
  /** Byte offset to pass as `offset` on the next read to continue a truncated
   * read; omitted when the whole file was returned. */
  next_offset?: number;
}

/** One file's slot in a `read_files` (multi-read) response. */
export interface MultiReadEntry {
  path: string;
  ok: boolean;
  content?: string;
  bytes_read?: number;
  total_bytes?: number;
  truncated?: boolean;
  binary?: boolean;
  next_offset?: number;
  error?: string;
}

export interface MultiReadResult {
  files: MultiReadEntry[];
}

export interface ApplyPatchFileResult {
  path: string;
  created: boolean;
  hunks_applied: number;
  new_size: number;
}

export interface ApplyPatchResult {
  ok: boolean;
  files_changed: number;
  files: ApplyPatchFileResult[];
}

export interface EditOp {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export interface MultiEditResult {
  edits_applied: number;
  total_replacements: number;
  new_size: number;
}

export interface GitResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  cwd: string;
  /** Repository settings that were not applied (filters, hooks), when any. */
  note?: string;
}

export interface WebFetchResult {
  url: string;
  status: number;
  content: string;
  bytes: number;
  truncated: boolean;
  /** Set when the site redirected to another host and that was not followed. */
  redirect_to?: string;
}

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResult {
  query: string;
  hits: WebSearchHit[];
}

export interface PdfResult {
  content: string;
  bytes_read: number;
  total_bytes: number;
  truncated: boolean;
}

export interface ScreenshotResult {
  path: string;
  bytes: number;
  /** Set when the image was kept in the app's own folder (no out_path). */
  note?: string;
}

/** Result of a Computer-Use screenshot: a downscaled base64 PNG the vision
 *  model receives, plus the geometry the action tools use to map image-pixel
 *  coordinates to display points. `image_b64` is stripped before the tool body
 *  reaches the model (re-attached as an image) — see runner/run-tool.ts. */
export interface CuScreenshotResult {
  ok: boolean;
  path: string;
  bytes: number;
  img_w: number;
  img_h: number;
  point_w: number;
  point_h: number;
  image_b64: string;
  mime: string;
}

/** The app Computer Use typing and keys go to, as an approval names it. */
export interface CuInputApp {
  pid: number;
  name: string;
  bundle_id: string | null;
}

export interface HttpReqInput {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeout_secs?: number;
  /** Do not follow a redirect to another host. */
  stay_on_host?: boolean;
}

export interface HttpResp {
  status: number;
  headers: Record<string, string>;
  body: string;
  bytes: number;
  truncated: boolean;
  /** Set when a redirect to another host was not followed. */
  redirect_to?: string;
}

/** A program an agent's command started that has a window over an approval
 *  request. */
export interface RequestCover {
  pid: number;
  /** The name macOS gives the program; the program chose it. */
  name: string;
}

export interface BrowserNavigateResult {
  status: number;
  title: string;
  url: string;
  screenshot_base64: string;
  /** The page tried to move to another site, which was not opened. */
  redirect_to?: string;
}

export interface BrowserOkResult {
  ok: boolean;
  /** The action moved the page toward another site, which was not opened. */
  redirect_to?: string;
}

export interface BrowserScreenshotResult {
  base64: string;
}

export interface BrowserTextResult {
  text: string;
}

export interface FormatResult {
  formatter: string;
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
}

export type TaskStatus =
  | "pending"
  | "running"
  | "done"
  | "cancelled"
  | "failed";

export interface TaskInfo {
  id: string;
  command: string;
  status: TaskStatus;
  created_at: number;
  finished_at?: number | null;
  result?: ShellResult | null;
  error?: string | null;
}

export interface WindowGeometry {
  width: number;
  height: number;
  x?: number | null;
  y?: number | null;
}

export interface CustomBackend {
  id: string;
  name: string;
  base_url: string;
  model: string;
  api_key?: string | null;
  /** May lead to this Mac or the local network. Unset: saved before this
   *  choice existed, which keeps that. False: only an address that itself is
   *  local (192.168.1.5, nas.local). */
  allow_lan?: boolean | null;
  /** Agreed to send the key over plain http, readable on the network. */
  allow_http_key?: boolean | null;
}

export interface SavedApi {
  id: string;
  name: string;
  base_url: string;
  auth_header?: string;
  auth_template?: string;
  description?: string | null;
  /** Redacted on disk ("__keychain__"); real value lives in the Keychain. */
  api_key?: string | null;
}

export interface AppSettings {
  workspace_root?: string | null;
  last_model?: string | null;
  last_backend?: string | null;
  memory_mode?: string | null;
  active_preset_id?: string | null;
  embedding_model?: string | null;
  recall_threshold?: number | null;
  window?: WindowGeometry | null;
  /** Persisted theme preference. "system" follows the OS appearance and
   *  live-updates; "dark"/"light" pin a concrete theme. Legacy files store the
   *  resolved concrete value, which still validates. */
  theme?: "system" | "dark" | "light" | null;
  custom_backends?: CustomBackend[] | null;
  mcp_servers?: McpServerConfig[] | null;
  /** First-run setup wizard completion flag. Absent on legacy installs. */
  setup_complete?: boolean | null;
  /** User-authored "About You" profile. Absent on legacy installs. */
  user_profile?: UserProfile | null;
  /** Cached machine profile for hardware-aware model sizing; re-detected weekly. */
  hardware_profile?: HardwareProfile | null;
  /** Ollama keep_alive sent with every local request ("5m" | "30m" | "-1"). */
  ollama_keep_alive?: string | null;
  /** Optional MLX speculative-decoding draft model (same tokenizer family). */
  mlx_draft_model?: string | null;
  /** Default max RESPONSE tokens for the MLX server (`--max-tokens`). mlx_lm.server
   *  has no context-window flag; this is the only generation knob. Absent/null =
   *  the server's own default (512). A per-request max_tokens still overrides. */
  mlx_max_tokens?: number | null;
  /** Automatic background update checks. Default ON: absent/`null` (legacy
   *  installs) and `true` both enable it; only an explicit `false` opts out
   *  (the Settings → General toggle). See useUpdateCheck. */
  auto_update_check?: boolean | null;
  /** Backend liveness probe (item 5). When enabled (default true), the
   *  restart-watcher checks a ready backend still answers a lightweight HTTP
   *  GET each tick and restarts/surfaces a wedged one. Absent = enabled. */
  backend_liveness_probe?: boolean | null;
  /** User-registered APIs the agent can call by name. Keys live in Keychain. */
  saved_apis?: SavedApi[] | null;
  /** Max agent tool-turns per run (default 80, clamped [5,400]). Raise for
   *  long multi-file builds that need more steps to finish. */
  agent_max_iterations?: number | null;
  /** Global cap on concurrently-running subagents (item 2). Default 4. Bounds
   *  fan-out breadth so a wide subagent tree can't launch unbounded loops. */
  max_concurrent_subagents?: number | null;
  /** Local-inference admission permits (item 1). Default 1 — serialize local
   *  inference so a fan-out doesn't thrash one GPU/CPU. Cloud routes bypass. */
  inference_permits?: number | null;
  /** Beginner "Simple mode" (W5B). When `true`, the agent toolbar + settings
   *  panel collapse the dense tool allowlist + advanced knobs to a curated
   *  minimal set, hiding the rest behind an Advanced expander. Absent/`null`
   *  (legacy installs / fresh users) and `false` both mean OFF — today's full
   *  advanced UI. Toggled from a visible Simple/Advanced control. */
  simple_mode?: boolean | null;
  /** Built-in tools the user has switched OFF in the Skills & Tools hub. A
   *  GLOBAL list of tool names that the agent-loop excludes from the system
   *  prompt's available-tools section, ON TOP of the per-preset allowlist (only
   *  ever further restricts). Absent/`null`/`[]` (legacy installs / fresh users)
   *  = nothing disabled = all tools enabled, i.e. today's behavior. */
  disabled_tools?: string[] | null;
  /** Gated macOS "Computer Use" mode. When `true`, the agent loop advertises +
   *  permits the cu_* desktop-control tools (screenshot → mouse/keyboard/
   *  scroll). Default OFF — absent/`null` (legacy/fresh) and `false` both mean
   *  disabled; an explicit per-machine opt-in on top of the per-call
   *  confirmation modal and macOS Accessibility permission. */
  computer_use_enabled?: boolean | null;
  /** Where the agent has Full access. Absent = it asks everywhere. */
  agent_full_access?: AgentFullAccess | null;
  /** Choices per model, by "<backend>:<model>". */
  model_options?: Record<string, ModelOptions> | null;
  /** Messaging gateway config (run the agent over chat platforms; v1 Telegram).
   *  Bot token lives in the Keychain, never here — this holds only the enable
   *  flag + allowed-sender allowlist. Absent (legacy/fresh) → gateway off. */
  messaging?: MessagingConfig | null;
  /** Outbound proxy (e.g. `socks5h://127.0.0.1:9050` for Tor). Requests from
   *  the app's Rust side use it; loopback (local backends) is never proxied.
   *  Empty/absent = direct. See net.rs for what is covered. */
  web_proxy?: string | null;
  /** The proxy URL the user confirmed cannot reach their local network. */
  web_proxy_confirmed?: string | null;
}

/** Where the agent works without asking, except before deleting for good,
 *  sending something out or spending money. Set only by the user. */
export interface AgentFullAccess {
  everywhere?: boolean;
  /** Project folders it is on for. */
  projects?: string[];
}

/** The user's choices for one model. */
export interface ModelOptions {
  /** Context size in tokens; absent = the app's default for the model. */
  context_tokens?: number | null;
  /** "off" or a level the model offers; absent = the model's own default. */
  thinking?: string | null;
}

/** Per-channel messaging gateway config. Secrets (tokens/passwords) live in the
 *  Keychain, never here — these hold the enable flag, the allowed-sender
 *  allowlist, and non-secret connection fields. */
export interface MessagingConfig {
  telegram?: TelegramChannelConfig;
  matrix?: MatrixChannelConfig;
  discord?: DiscordChannelConfig;
  slack?: SlackChannelConfig;
  mattermost?: MattermostChannelConfig;
  email?: EmailChannelConfig;
}
export interface TelegramChannelConfig {
  enabled?: boolean;
  /** Numeric Telegram user IDs (as strings). The gateway refuses to start with
   *  an empty allowlist (safety). */
  allowed_user_ids?: string[];
  /** Answer in group rooms too, only when the bot is @mentioned. Off by
   *  default (direct messages only); everyone in the room sees the replies. */
  allow_groups?: boolean;
}
export interface MatrixChannelConfig {
  enabled?: boolean;
  allowed_user_ids?: string[];
  /** Homeserver base URL, e.g. https://matrix.org */
  homeserver?: string;
  /** The bot's own @user:server (used to skip its own messages). */
  bot_user_id?: string;
  /** Answer in group rooms too, only when the bot is @mentioned. Off by
   *  default (direct messages only); everyone in the room sees the replies. */
  allow_groups?: boolean;
}
export interface DiscordChannelConfig {
  enabled?: boolean;
  allowed_user_ids?: string[];
  /** Answer in group rooms too, only when the bot is @mentioned. Off by
   *  default (direct messages only); everyone in the room sees the replies. */
  allow_groups?: boolean;
}
export interface SlackChannelConfig {
  enabled?: boolean;
  allowed_user_ids?: string[];
  /** Answer in group rooms too, only when the bot is @mentioned. Off by
   *  default (direct messages only); everyone in the room sees the replies. */
  allow_groups?: boolean;
}
export interface MattermostChannelConfig {
  enabled?: boolean;
  allowed_user_ids?: string[];
  /** Server base URL, e.g. https://your.mattermost.com */
  server_url?: string;
  /** Answer in group rooms too, only when the bot is @mentioned. Off by
   *  default (direct messages only); everyone in the room sees the replies. */
  allow_groups?: boolean;
}
export interface EmailChannelConfig {
  enabled?: boolean;
  /** Allowed sender email addresses. */
  allowed_user_ids?: string[];
  imap_host?: string;
  imap_port?: number;
  smtp_host?: string;
  smtp_port?: number;
  username?: string;
  /** authserv-id of the receiving mail server (e.g. mx.google.com). Mail is
   *  accepted only when that server's Authentication-Results header shows a
   *  DMARC or aligned DKIM pass for the sender's domain. */
  auth_serv_id?: string;
  /** Other addresses that deliver into this mailbox (aliases, forwarding
   *  addresses), comma separated. */
  also_addressed_as?: string;
}

/** Live status of the messaging gateway (mirrors Rust GatewayStatus). */
export interface GatewayStatus {
  running: boolean;
  channel: string;
  bot_username: string | null;
  last_error: string | null;
  started_at: number;
  messages_accepted: number;
  messages_blocked: number;
  allowed_count: number;
}

/**
 * Explicit, user-edited identity facts injected into chat + workflow system
 * prompts so the model knows who the user is. Never auto-populated.
 */
export interface UserProfile {
  /** Master switch — when false the profile is ignored even if filled. */
  enabled: boolean;
  name?: string | null;
  occupation?: string | null;
  location?: string | null;
  /** Free-text "anything else the AI should know about you". */
  about?: string | null;
  /** Free-text "how the AI should respond" (tone, format, length). */
  response_style?: string | null;
}

export interface McpServerConfig {
  name: string;
  command: string;
  args?: string[];
  /** Variables. A saved value comes back as "__keychain__": the value itself
   *  stays in the Keychain and Rust fills it in when this same command,
   *  arguments and other variables start. A new value is sent in plaintext
   *  once, then stored; changing one variable drops the saved others. */
  env?: Record<string, string>;
  /** Variables of `env` the server gets as files: each one's value is
   *  written to a private file and the server gets its path in
   *  `<NAME>_FILE` instead of the value. */
  env_files?: string[];
  enabled?: boolean;
  /** Remote (streamable-HTTP) endpoint. When set, this is a remote server and
   *  command/args/env are ignored; the token lives in the Keychain. */
  url?: string;
  /** UI-only: entry read from the pre-paint index (never saved or started). */
  placeholder?: boolean;
  /** UI-only: transport of a placeholder entry (it carries no url). */
  transport?: "stdio" | "remote";
}

/** What a saved token would do for a server name + URL. */
export interface McpTokenStatus {
  /** none | match (saved for this server) | other (saved for another server,
   *  not sent) | unbound (older format, not used) */
  state: "none" | "match" | "other" | "unbound";
  host?: string | null;
}

export interface McpServerInfo {
  name: string;
  command: string;
  args: string[];
  status: string;
  tool_count: number;
  last_error?: string | null;
  /** "stdio" or "remote". */
  transport?: string;
  /** The tool list against the one you accepted: "new" on the first connect
   *  (shown for review), "changed" when it differs (its tools are off until
   *  you review and accept the new list). */
  tools_state?: McpToolsState;
  /** Hash of the current tool list (what accepting it accepts). */
  tools_hash?: string;
}

export type McpToolsState = "accepted" | "new" | "changed";

/** A running server's current tool list in full, for review. */
export interface McpToolReview {
  state: McpToolsState;
  hash: string;
  tools: McpToolDescriptor[];
}

/** A normalized MCP registry listing from the official registry. */
export interface McpRegistryEntry {
  id: string;
  title: string;
  description: string;
  transport: "remote" | "package" | "unknown";
  remote_url: string | null;
  package_registry: string | null; // "npm" | "pypi" | …
  package_name: string | null;
  /** Needed to start it; `<name>` stands for a value the user has to give. */
  package_args: string[];
  /** Environment variables it cannot start without. */
  env_required: string[];
  homepage: string | null;
}

export interface McpRegistryPage {
  servers: McpRegistryEntry[];
  /** Pass back to get the servers after these; null at the end. */
  next: string | null;
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface ShellResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
  timed_out: boolean;
  /** Whether the child ran inside the shell sandbox. */
  sandboxed?: boolean;
}

/** Whether the shell sandbox is in force (`agent_sandbox_status`). */
export interface SandboxStatus {
  active: boolean;
  /** Why it is off, when it is. */
  reason: string | null;
}

/** A folder the person added that sandboxed commands may write to. */
export interface WriteFolder {
  path: string;
  /** Why commands may not write there now (it became protected), if so. */
  refused: string | null;
}

export interface EditResult {
  replacements: number;
  new_size: number;
}

export interface ExistsResult {
  exists: boolean;
  kind?: "file" | "dir" | "symlink";
  size?: number;
}

export interface SearchHit {
  path: string;
  line: number;
  text: string;
  /** Up to `context` lines before the match (present only when context > 0). */
  before?: string[];
  /** Up to `context` lines after the match. */
  after?: string[];
}

export interface SearchResult {
  hits: SearchHit[];
  files_scanned: number;
  truncated_hits: boolean;
  truncated_scan: boolean;
}

/** What a person let one call use besides what every command may, each named
 *  in the approval dialog. */
export interface Granted {
  ollama?: boolean;
  /** Disks, the clipboard and app settings. */
  mac?: boolean;
}

/** Who let a command run, which decides how far its writes go: a person who
 *  approved exactly this one, or Full access. Neither: the workspace,
 *  temporary folders, package caches and folders the person added. */
export interface WriteReach {
  asked?: boolean;
  fullAccess?: boolean;
}

export interface ShellOpts {
  cwd?: string;
  env?: [string, string][];
  /** Per-call wall-clock budget in seconds. Clamped to [1, 600] server-side;
   * `undefined` falls back to the 30s default. */
  timeout_secs?: number;
  /** Set only when a person approved this exact call after being told the
   * sandbox is off. Without it nothing runs while the sandbox is unavailable. */
  allow_unsandboxed?: boolean;
  /** Set only when a person approved this exact command in the approval
   * dialog. Without it a plain reading command reads only what the file tools
   * may read. */
  asked?: boolean;
  /** Set only when a person approved that this exact call may use Ollama's API. */
  use_ollama?: boolean;
  /** A person let this call use disks, the clipboard and app settings. */
  use_mac?: boolean;
  /** The run has Full access: writes are refused only in protected places. */
  full_access?: boolean;
  /** Nobody was asked, because the command only reads: it runs unable to write,
   *  use the network or read more than the read tools. */
  read_only?: boolean;
}

export type MemoryScope = "global" | "project" | "conversation";

export interface Memory {
  id: number;
  content: string;
  conversation_id: number | null;
  source_msg_id: number | null;
  tags: string;
  status: "active" | "pending" | "archived";
  created_at: number;
  last_used_at: number | null;
  scope: MemoryScope;
  project_root?: string | null;
  score?: number;
}

export type MemoryMode = "off" | "manual" | "queue" | "direct";

/** Mirror of `.froglips/policy.json` — see `src-tauri/src/policy.rs`. */
export interface ProjectPolicy {
  schema?: number | null;
  allowed_shell_prefixes?: string[] | null;
  allowed_write_paths?: string[] | null;
  denied_write_paths?: string[] | null;
  auto_approve_dangerous_tools?: string[] | null;
  notes?: string | null;
  source_path?: string | null;
  /** Policies further up the tree whose deny rules also apply here. */
  inherited_from?: string[] | null;
}

/* ── Agent audit log ── */

export type AuditApproval =
  | "auto"
  | "user_allowed"
  | "session_allowed"
  | "full_access"
  | "denied";
export type AuditOutcome =
  | "ok"
  | "error"
  | "denied"
  | "stall_guard"
  | "duplicate"
  | "dry_run";

export interface AgentAuditEntry {
  ts?: number;
  conversation_id?: string | null;
  tool_name: string;
  args_json: string;
  result_body?: string;
  duration_ms: number;
  approval: AuditApproval;
  outcome: AuditOutcome;
  error_kind?: string | null;
  /** Optional workflow_runs.id — populated by the workflow runner so audit
   * rows produced inside a workflow can be filtered out of the per-chat
   * view and linked back to the run that created them. */
  workflow_run_id?: number | null;
}

export interface AgentAuditFilter {
  conversation_id?: string | null;
  tool_name?: string | null;
  since_ts?: number | null;
  until_ts?: number | null;
  limit?: number | null;
  offset?: number | null;
}

/** One FTS5 message-level search hit (Knowledge → History). */
export interface FtsMessageHit {
  message_id: number;
  conversation_id: number;
  conversation_title: string;
  role: string;
  created_at: number;
  /** snippet() output with [ ] markers around matched terms. */
  snippet: string;
}

export interface AgentAuditRow {
  id: number;
  ts: number;
  conversation_id: string | null;
  tool_name: string;
  args_json: string;
  result_hash: string;
  result_size: number;
  duration_ms: number;
  approval: AuditApproval;
  outcome: AuditOutcome;
  error_kind: string | null;
  workflow_run_id: number | null;
}

export interface AgentAuditStats {
  total_calls_24h: number;
  /** Tool calls in the last 24h that returned an error. */
  error_calls_24h: number;
  /** error_calls_24h / total_calls_24h (0 when no calls). */
  error_rate_24h: number;
  top_tools_24h: Array<{ tool_name: string; count: number }>;
  avg_duration_ms_24h: Array<{ tool_name: string; avg_ms: number }>;
}

/* ── Session metrics (one row per `runAgentLoop` execution) ── */

export interface AgentSessionMetricsEntry {
  ts?: number;
  conversation_id: string;
  iterations: number;
  tool_calls: number;
  total_tool_ms: number;
  total_llm_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export interface AgentSessionMetricsRow {
  id: number;
  ts: number;
  conversation_id: string;
  iterations: number;
  tool_calls: number;
  total_tool_ms: number;
  total_llm_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export interface ToolLatencyRow {
  tool_name: string;
  count: number;
  avg_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
}

export interface ApprovalCount {
  approval: string;
  count: number;
}

export interface DashboardSummary {
  window_since_ts: number;
  window_until_ts: number;
  tool_counts: Array<{ tool_name: string; count: number }>;
  tool_latency: ToolLatencyRow[];
  approval_counts: ApprovalCount[];
  session_metrics: AgentSessionMetricsRow[];
  total_prompt_tokens: number;
  total_completion_tokens: number;
}

/* ── Filesystem watcher ─────────────────────────────────────────────────── */

export interface WatchHandle {
  watch_id: string;
  path: string;
  glob: string | null;
}

export interface WatchInfo {
  watch_id: string;
  path: string;
  glob: string | null;
  started_at: number;
  events_seen: number;
  buffered: number;
  dropped: number;
}

export interface WatchEvent {
  kind: "created" | "modified" | "deleted" | "renamed" | "other";
  path: string;
  ts: number;
}

export interface WatchPoll {
  events: WatchEvent[];
  next_ts: number;
  dropped: number;
}

/* ── RAG (project knowledge) ────────────────────────────────────────── */

export interface RagCorpusInfo {
  id: number;
  name: string;
  root_path: string;
  chunk_count: number;
  created_at: number;
  updated_at: number;
  /**
   * Whether the corpus's source folder has drifted since its last ingest.
   *
   * W4-RAG3: the cheap `rag_list_corpora` payload OMITS this
   * field (computing it walks + stats every file under each corpus root, far
   * too heavy per-list), so it arrives `undefined` from the list call. The
   * RagPanel fills it in lazily, one corpus at a time, via the on-demand
   * `rag_corpus_stale` command, then renders a "Stale" badge when `true`.
   */
  stale?: boolean | null;
  /** Glob filter the corpus was ingested with (null = whole folder). */
  glob?: string | null;
  /** False for corpora indexed before the filter was recorded: not refreshed
   *  automatically, and the panel asks for a filter before re-ingesting. */
  filter_known?: boolean;
}

export interface RagIngestReport {
  corpus_id: number;
  files_seen: number;
  files_indexed: number;
  chunks_created: number;
  total_bytes: number;
  duration_ms: number;
}

export interface RagHit {
  path: string;
  snippet: string;
  score: number;
  start_byte: number;
  end_byte: number;
  /** Set when the path itself contains injection patterns (treat as data). */
  injection_warning?: string;
}

/* ── Workflows (agent orchestration) ────────────────────────────────── */

/**
 * One agent card on the workflow canvas — a configured agent run. `preset`
 * resolves via `loadAllPresets`; `tools` is a tool allowlist (empty = preset
 * default); `backend` is null to inherit the app default. `x`/`y` are canvas
 * coordinates and carry no runtime meaning.
 */
export interface WorkflowCard {
  id: string;
  name: string;
  preset: string;
  prompt: string;
  /**
   * Per-card system prompt override. When non-empty, this REPLACES the
   * `preset.systemPromptOverride` value when the card runs — so a card can
   * customize behavior without forcing the user to create a brand-new preset.
   * Null/absent/empty = fall back to the preset's system prompt (legacy
   * behavior). The env block (workspace + date + tools) is always appended
   * after this string by `buildSystemPrompt`.
   */
  systemPrompt?: string | null;
  tools: string[];
  schedule: string | null;
  backend: string | null;
  /**
   * When true, this card auto-approves its own tool calls without prompting —
   * on BOTH manual and scheduled runs (the CardForm UI states this) — but only
   * for tool names in its `tools` allowlist. Non-listed tools are always
   * refused, and irreversible tools (delete_path/kill_process/agent_undo) are
   * never auto-approved even when unattended. When false, the card uses the
   * normal deny-all/confirmation gate. Default false.
   */
  unattended?: boolean;
  /**
   * Specific model id this agent runs on. Null/absent = fall back to the
   * backend's current model.
   */
  model?: string | null;
  /**
   * False/absent = the card sits in the "deck" (created but not on the
   * canvas); true = placed on the workflow canvas at its x/y.
   */
  placed?: boolean;
  x: number;
  y: number;
  /**
   * Phase 1.6 retry policy. When set, the runner re-invokes the agent
   * loop up to `max` additional times if the card returns `status:
   * error`. Each retry sleeps `backoff_ms` (default 1000) — backoff is
   * NOT exponential by default to keep the UX predictable.
   *
   * Null/absent = no retries (default; matches v1 behavior).
   */
  retry?: { max: number; backoff_ms?: number } | null;
  /**
   * Phase 1.3 per-card model parameters. Threaded through to the
   * agent-loop `params` field which the backend client honors.
   * Null/absent fields fall back to the backend default.
   */
  params?: {
    temperature?: number | null;
    top_p?: number | null;
    max_tokens?: number | null;
  } | null;
  /**
   * Optional accent color for the card's canvas node — a hex string from
   * {@link WORKFLOW_CARD_COLORS}. Null/absent = the default neutral
   * surface. Purely cosmetic: lets the user colour-code agents on a
   * busy canvas (e.g. all researchers blue, all writers green).
   */
  color?: string | null;
  /**
   * Orchestration node type. Absent/`"agent"` = the legacy single-agent card
   * (one `runAgentLoop` pass). Other values turn the card into an orchestrator
   * that fans out / loops / escalates sub-runs internally — see
   * {@link WorkflowNodeType} and `src/lib/workflow/nodes`. Backward compatible:
   * every pre-existing card normalizes to `"agent"`.
   */
  nodeType?: WorkflowNodeType;
  /**
   * Per-node-type tuning. Each field is validated + clamped in
   * `normalizeWorkflowCard`; unknown/out-of-range values fall back to the
   * handler default. Ignored entirely when `nodeType` is `"agent"`.
   */
  nodeConfig?: WorkflowNodeConfig | null;
  /**
   * Set true ONLY by the advanced `create_flow` builder: a card
   * the chat model authored with elevated capabilities (a non-agent nodeType,
   * a verifyCmd, or network/edit/shell tools beyond the safe read-only set).
   * The runner AND the scheduler REFUSE to execute a card with
   * `needsReview === true` — the user must open it in the editor and "Arm" it
   * (which flips this to false) after reviewing the tools it was granted.
   * Only the UI can clear it; the model can never set it false. This is the
   * gate that makes chat-authored powerful Flows safe: worst case is an inert
   * Flow that will not run until a human reviews and arms each elevated card.
   */
  needsReview?: boolean;
  /** Who wrote the card, when it was not the user. Shown in the Arm banner. */
  origin?: "imported" | "assistant" | null;
  /**
   * Canonical workspace root in force when the user last approved this card
   * (Armed it, turned on auto-approve or set a schedule). `""` = no folder was
   * chosen (home folder). Null/absent = never recorded, so the card may not run
   * on a schedule until the user approves it for a folder.
   */
  armedWorkspace?: string | null;
  /**
   * The user's answer to "this card can read local data AND reach the web".
   * true = requests may go to any site; false = the user declined; absent = not
   * asked yet. Only the UI sets it.
   */
  egressAck?: boolean;
}

/**
 * Orchestration node kinds. The card's `prompt`/`preset`/`model`/`backend`
 * remain the BASE configuration; the node type changes how that base is
 * executed:
 *   - `agent`       — one agent-loop pass (default, legacy).
 *   - `moa`         — Mixture-of-Agents: N proposers in parallel → 1 synthesis.
 *   - `consistency` — self-consistency: N samples of the same prompt → vote/synth.
 *   - `critic`      — generate → critic scores → revise, until pass or maxIters.
 *   - `cascade`     — run base (cheap/local); if critic score < threshold,
 *                     escalate to a stronger model/backend.
 *   - `router`      — a classifier picks the best route (model/backend/preset)
 *                     for the task, then runs it (internal selection — keeps the
 *                     linear-graph invariant).
 *   - `blackboard`  — operate on the shared workflow scratchpad (summarize /
 *                     snapshot / clear) so downstream cards share state.
 *   - `budget`      — run the base agent under a token/time ceiling, returning
 *                     the best partial result if the cap is hit.
 */
export type WorkflowNodeType =
  | "agent"
  | "moa"
  | "consistency"
  | "critic"
  | "cascade"
  | "router"
  | "blackboard"
  | "budget"
  | "parallel";

/** One route option for a `router` node. */
export interface WorkflowRoute {
  /** Short label shown to the classifier + in the UI (e.g. "code", "math"). */
  label: string;
  /** Natural-language condition the classifier matches against (e.g. "task is about code"). */
  when: string;
  model?: string | null;
  backend?: string | null;
  preset?: string | null;
}

/**
 * Per-node-type configuration. A single loose bag (rather than a discriminated
 * union) so the persisted `graph_json` stays forward/backward compatible — a
 * field that doesn't apply to the active `nodeType` is simply ignored. Every
 * field is clamped on load.
 */
export interface WorkflowNodeConfig {
  /** moa: proposer count · consistency: sample count. Clamped 2..8. */
  members?: number;
  /** moa/consistency: instruction for the aggregation/synthesis pass. */
  synthPrompt?: string | null;
  /** moa/consistency: model for the synthesis pass (null = card model). */
  synthModel?: string | null;
  /** moa/consistency: backend for the synthesis pass (null = card backend). */
  synthBackend?: string | null;
  /** consistency: "synth" merges samples; "vote" picks the modal answer. */
  voteMode?: "synth" | "vote";
  /** critic: max generate→revise iterations. Clamped 1..6. */
  maxIters?: number;
  /** critic/cascade: pass/keep score 0..100. */
  passThreshold?: number;
  /** critic: instruction for the critic pass. */
  criticPrompt?: string | null;
  /** critic/cascade: model for the critic/scorer pass (null = card model). */
  criticModel?: string | null;
  /** critic/cascade: backend for the critic/scorer pass (null = card backend). */
  criticBackend?: string | null;
  /** cascade: stronger model to escalate to when base scores low. */
  escalateModel?: string | null;
  /** cascade: backend for the escalation model (null = card backend). */
  escalateBackend?: string | null;
  /** router: candidate routes the classifier chooses among. */
  routes?: WorkflowRoute[];
  /** router: classifier model (null = card model). */
  routerModel?: string | null;
  /** router: classifier backend (null = card backend). */
  routerBackend?: string | null;
  /** blackboard: operation to run against the shared scratchpad. */
  blackboardOp?: "summarize" | "snapshot" | "clear";
  /** any node: output-token ceiling per sub-run. Null = unlimited. */
  maxTokens?: number | null;
  /** any node: wall-clock ceiling (ms) for the whole card. Null = unlimited. */
  maxMs?: number | null;
  /** any node: behavior when a cap is hit — "stop" (error) or "best" (return partial). */
  onExceed?: "stop" | "best";
  /**
   * critic: shell command executed before each critique pass (same confined
   * `agent_run_shell` path the run_shell tool uses). Exit code + output tail
   * are injected into the critic prompt as a VERIFICATION RESULT block so the
   * score is grounded in real execution, not vibes. Null = no verification.
   */
  verifyCmd?: string | null;
  /**
   * critic: system prompt for the CRITIQUE pass only. Replaces the generator
   * card's persona so the critic can judge from a different stance. Null =
   * inherit the card persona (legacy behavior).
   */
  criticSystemPrompt?: string | null;
  /**
   * any node: gate/halt. After the card completes, if the shared scratchpad
   * entry at `key` equals `equals` the flow stops CLEANLY (downstream cards
   * skipped, run still records ok). Null = never halt.
   */
  haltWhen?: { key: string; equals: string } | null;
  /**
   * any node: a yes/no question the APP puts to the user after this card and
   * before the next one. Only an explicit Yes continues; No, a closed dialog, a
   * timeout or nobody to ask stops the flow. Null = no question.
   */
  confirmBeforeNext?: string | null;
  /** parallel: explicit per-branch task prompts; each runs concurrently as its
   *  own branch (overrides `members`). */
  branchPrompts?: string[] | null;
}

/** Most sub-runs one card may fan out to (proposers, samples, branches). */
export const WORKFLOW_MAX_FANOUT = 8;

/** Node types selectable in the CardForm UI, with human labels + blurbs. */
export const WORKFLOW_NODE_TYPES: ReadonlyArray<{
  value: WorkflowNodeType;
  label: string;
  blurb: string;
}> = [
  { value: "agent", label: "Agent", blurb: "One agent pass (default)." },
  {
    value: "moa",
    label: "Mixture-of-Agents",
    blurb: "N agents in parallel → synthesized answer.",
  },
  {
    value: "consistency",
    label: "Self-Consistency",
    blurb: "Sample N times → vote / merge.",
  },
  {
    value: "critic",
    label: "Critic Loop",
    blurb: "Generate → critique → revise until it passes.",
  },
  {
    value: "cascade",
    label: "Cascade",
    blurb: "Cheap model first; escalate to a stronger one if weak.",
  },
  {
    value: "router",
    label: "Router",
    blurb: "Classify the task → run the best-fit model/role.",
  },
  {
    value: "blackboard",
    label: "Blackboard",
    blurb: "Summarize / snapshot / clear shared run memory.",
  },
  {
    value: "budget",
    label: "Budget",
    blurb: "Run under a token/time ceiling; return best effort.",
  },
  {
    value: "parallel",
    label: "Parallel",
    blurb: "Run independent branches at once → collected results.",
  },
];

/**
 * Curated accent palette for workflow card nodes. Hand-picked, readable on
 * the dark canvas, and distinct from each other + from the run-state badge
 * colours (idle grey / running amber / done green / failed red). `value` is
 * stored verbatim in `WorkflowCard.color`; `null` is the neutral default.
 */
export const WORKFLOW_CARD_COLORS: ReadonlyArray<{
  name: string;
  value: string | null;
}> = [
  { name: "Default", value: null },
  { name: "Indigo", value: "#6366f1" },
  { name: "Sky", value: "#0ea5e9" },
  { name: "Emerald", value: "#10b981" },
  { name: "Amber", value: "#f59e0b" },
  { name: "Rose", value: "#f43f5e" },
  { name: "Violet", value: "#a855f7" },
  { name: "Slate", value: "#64748b" },
];

/** Directed link between two cards (card ids). Linear chains only in v1. */
export interface WorkflowEdge {
  from: string;
  to: string;
}

/** The canvas graph — the unit persisted as `graph_json`. */
export interface WorkflowGraph {
  cards: WorkflowCard[];
  edges: WorkflowEdge[];
}

/**
 * A saved workflow. The backend stores the graph as a JSON string column
 * (`graph_json`); `parseWorkflow`/`serializeWorkflowGraph` convert to/from the
 * typed `graph` shape used everywhere in the frontend.
 */
export interface Workflow {
  id: number;
  name: string;
  graph: WorkflowGraph;
  created_at: number;
  updated_at: number;
}

/** Raw workflow row as returned by the Tauri commands (graph still a string). */
export interface RawWorkflow {
  id: number;
  name: string;
  graph_json: string;
  created_at: number;
  updated_at: number;
}

/**
 * A persisted roundtable OUTCOME (a completed run's transcript), stored in
 * db.sqlite so it survives restart. `RoundtableRunSummary` is the cheap list
 * row; `RoundtableRun` adds the full `transcript_json` blob (a JSON-encoded
 * {config, turns, totals, endReason, completedAt}).
 */
export interface RoundtableRunSummary {
  id: number;
  /** The frontend SavedTable id this outcome came from (null = ad-hoc run). */
  table_id: string | null;
  name: string;
  topic: string;
  turns: number;
  created_at: number;
}

export interface RoundtableRun extends RoundtableRunSummary {
  transcript_json: string;
}

/**
 * Validate and normalize one raw card. Returns a well-formed `WorkflowCard`,
 * or `null` if required string fields are missing — a malformed card is
 * dropped rather than allowed to crash the runner (e.g. `card.tools.length`).
 */
function normalizeWorkflowCard(raw: unknown): WorkflowCard | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (
    typeof c.id !== "string" ||
    typeof c.name !== "string" ||
    typeof c.preset !== "string" ||
    typeof c.prompt !== "string"
  ) {
    return null;
  }
  const tools = Array.isArray(c.tools)
    ? c.tools.filter((t): t is string => typeof t === "string")
    : [];
  // Per-card system prompt override. Hard-cap at 16 KB so a corrupt or
  // adversarial graph_json blob can't push a runaway-size string into every
  // run's context window. Anything past the cap is truncated rather than
  // dropping the card entirely.
  const SYSTEM_PROMPT_MAX = 16_384;
  const rawSys = typeof c.systemPrompt === "string" ? c.systemPrompt : null;
  const systemPrompt =
    rawSys && rawSys.length > SYSTEM_PROMPT_MAX
      ? rawSys.slice(0, SYSTEM_PROMPT_MAX)
      : rawSys;
  // Card accent color: only accept a value that's in the curated palette
  // (or null). A corrupt/adversarial blob can't inject an arbitrary CSS
  // string into the node's inline `style` this way.
  const color =
    typeof c.color === "string" &&
    WORKFLOW_CARD_COLORS.some((p) => p.value === c.color)
      ? c.color
      : null;
  return {
    id: c.id,
    name: c.name,
    preset: c.preset,
    prompt: c.prompt,
    systemPrompt,
    color,
    tools,
    schedule: typeof c.schedule === "string" ? c.schedule : null,
    backend: typeof c.backend === "string" ? c.backend : null,
    unattended: c.unattended === true,
    // Defaults false: a card is runnable unless an advanced create_flow build
    // explicitly flagged it for human review. Persisted so the arm state
    // survives reload; only the CardForm "Arm" action clears it.
    needsReview: c.needsReview === true,
    origin:
      c.origin === "imported" || c.origin === "assistant" ? c.origin : null,
    armedWorkspace:
      typeof c.armedWorkspace === "string" ? c.armedWorkspace : null,
    ...(typeof c.egressAck === "boolean" ? { egressAck: c.egressAck } : {}),
    model: typeof c.model === "string" ? c.model : null,
    // Legacy workflows pre-date the deck/canvas split — every card was on the
    // canvas. Missing `placed` therefore defaults to `true` so old workflows
    // don't load with their cards stranded in the deck. Only an explicit
    // `placed: false` puts a card in the deck.
    placed: c.placed === false ? false : true,
    // Reject NaN, ±Infinity, and absurd magnitudes — `typeof NaN === "number"`
    // and React Flow's viewport math goes off the rails if a node lands at
    // 1e308. A finite range of ±1e6 covers every reasonable canvas position.
    x:
      typeof c.x === "number" && Number.isFinite(c.x) && Math.abs(c.x) <= 1e6
        ? c.x
        : 0,
    y:
      typeof c.y === "number" && Number.isFinite(c.y) && Math.abs(c.y) <= 1e6
        ? c.y
        : 0,
    // Phase 1.6 retry policy. Caps: max ≤ 5 retries (anything higher
    // is almost always a config mistake), backoff_ms ≤ 60s.
    retry: (() => {
      const r = c.retry as Record<string, unknown> | null | undefined;
      if (!r || typeof r !== "object") return null;
      const max =
        typeof r.max === "number" && Number.isFinite(r.max)
          ? Math.max(0, Math.min(5, Math.floor(r.max)))
          : null;
      if (max === null || max === 0) return null;
      const rawBackoff =
        typeof r.backoff_ms === "number" && Number.isFinite(r.backoff_ms)
          ? r.backoff_ms
          : 1000;
      const backoff = Math.max(0, Math.min(60_000, Math.floor(rawBackoff)));
      return { max, backoff_ms: backoff };
    })(),
    // Phase 1.3 per-card model params. Each field independently
    // clamped; null/absent falls through to backend defaults.
    params: (() => {
      const p = c.params as Record<string, unknown> | null | undefined;
      if (!p || typeof p !== "object") return null;
      const clamp = (v: unknown, lo: number, hi: number): number | null => {
        if (typeof v !== "number" || !Number.isFinite(v)) return null;
        return Math.max(lo, Math.min(hi, v));
      };
      const temperature = clamp(p.temperature, 0, 2);
      const top_p = clamp(p.top_p, 0, 1);
      const max_tokens = (() => {
        if (typeof p.max_tokens !== "number" || !Number.isFinite(p.max_tokens))
          return null;
        if (p.max_tokens <= 0) return null;
        return Math.max(1, Math.min(131072, Math.floor(p.max_tokens)));
      })();
      if (temperature == null && top_p == null && max_tokens == null)
        return null;
      return { temperature, top_p, max_tokens };
    })(),
    // Orchestration node type. Unknown/absent → "agent" (legacy single pass).
    nodeType: ((): WorkflowNodeType => {
      const valid: WorkflowNodeType[] = [
        "agent",
        "moa",
        "consistency",
        "critic",
        "cascade",
        "router",
        "blackboard",
        "budget",
        "parallel",
      ];
      return typeof c.nodeType === "string" &&
        (valid as string[]).includes(c.nodeType)
        ? (c.nodeType as WorkflowNodeType)
        : "agent";
    })(),
    // Per-node config, each field clamped. Returns null when nothing valid is
    // present so an "agent" card stays lean.
    nodeConfig: normalizeNodeConfig(c.nodeConfig),
  };
}

/**
 * Validate + clamp a raw `nodeConfig` blob. Every numeric field is bounded so a
 * corrupt/adversarial `graph_json` can't spawn 10 000 parallel sub-agents or an
 * unbounded critic loop. Strings are length-capped. Returns null if nothing
 * usable survives.
 */
function normalizeNodeConfig(raw: unknown): WorkflowNodeConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const STR_CAP = 16_384;
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.trim().length > 0 ? v.slice(0, STR_CAP) : null;
  const intIn = (v: unknown, lo: number, hi: number): number | null => {
    if (typeof v !== "number" || !Number.isFinite(v)) return null;
    return Math.max(lo, Math.min(hi, Math.floor(v)));
  };
  const out: WorkflowNodeConfig = {};
  const members = intIn(r.members, 2, WORKFLOW_MAX_FANOUT);
  if (members != null) out.members = members;
  const synthPrompt = str(r.synthPrompt);
  if (synthPrompt) out.synthPrompt = synthPrompt;
  out.synthModel = str(r.synthModel);
  out.synthBackend = str(r.synthBackend);
  if (r.voteMode === "synth" || r.voteMode === "vote")
    out.voteMode = r.voteMode;
  const maxIters = intIn(r.maxIters, 1, 6);
  if (maxIters != null) out.maxIters = maxIters;
  const passThreshold = intIn(r.passThreshold, 0, 100);
  if (passThreshold != null) out.passThreshold = passThreshold;
  const criticPrompt = str(r.criticPrompt);
  if (criticPrompt) out.criticPrompt = criticPrompt;
  out.criticModel = str(r.criticModel);
  out.criticBackend = str(r.criticBackend);
  out.escalateModel = str(r.escalateModel);
  out.escalateBackend = str(r.escalateBackend);
  if (Array.isArray(r.routes)) {
    const routes: WorkflowRoute[] = [];
    for (const rr of r.routes.slice(0, 8)) {
      if (!rr || typeof rr !== "object") continue;
      const o = rr as Record<string, unknown>;
      const label = str(o.label);
      const when = str(o.when);
      if (!label || !when) continue;
      routes.push({
        label,
        when,
        model: str(o.model),
        backend: str(o.backend),
        preset: str(o.preset),
      });
    }
    if (routes.length > 0) out.routes = routes;
  }
  out.routerModel = str(r.routerModel);
  out.routerBackend = str(r.routerBackend);
  if (
    r.blackboardOp === "summarize" ||
    r.blackboardOp === "snapshot" ||
    r.blackboardOp === "clear"
  ) {
    out.blackboardOp = r.blackboardOp;
  }
  const maxTokens = intIn(r.maxTokens, 1, 1_000_000);
  if (maxTokens != null) out.maxTokens = maxTokens;
  const maxMs = intIn(r.maxMs, 1000, 3_600_000);
  if (maxMs != null) out.maxMs = maxMs;
  if (r.onExceed === "stop" || r.onExceed === "best") out.onExceed = r.onExceed;
  out.verifyCmd = str(r.verifyCmd);
  out.criticSystemPrompt = str(r.criticSystemPrompt);
  if (r.haltWhen && typeof r.haltWhen === "object") {
    const h = r.haltWhen as Record<string, unknown>;
    const key = str(h.key);
    // `equals` may legitimately be the empty string (matching a card that
    // wrote "" to the pad), so it skips the trim-non-empty rule `str` applies.
    const equals =
      typeof h.equals === "string" ? h.equals.slice(0, STR_CAP) : null;
    if (key && equals != null) out.haltWhen = { key, equals };
  }
  out.confirmBeforeNext = str(r.confirmBeforeNext);
  if (Array.isArray(r.branchPrompts)) {
    const prompts = r.branchPrompts
      .filter((p): p is string => typeof p === "string")
      .slice(0, WORKFLOW_MAX_FANOUT)
      .map((p) => p.slice(0, STR_CAP));
    if (prompts.length > 0) out.branchPrompts = prompts;
  }
  // Drop null-only string fields to keep the object lean, then bail if empty.
  for (const k of Object.keys(out) as (keyof WorkflowNodeConfig)[]) {
    if (out[k] == null) delete out[k];
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Parse a backend `RawWorkflow` row into a typed `Workflow`. */
export function parseWorkflow(raw: RawWorkflow): Workflow {
  let graph: WorkflowGraph = { cards: [], edges: [] };
  try {
    const parsed = JSON.parse(raw.graph_json) as Partial<WorkflowGraph>;
    if (parsed && Array.isArray(parsed.cards) && Array.isArray(parsed.edges)) {
      // Drop or normalize malformed cards; drop edges to unknown card ids.
      // Duplicate ids would collide in React's key map and silently drop
      // one card from the runner's `byId` Map — keep the first occurrence
      // and discard the rest with a one-line audit signal.
      const seen = new Set<string>();
      const cards: WorkflowCard[] = [];
      for (const raw of parsed.cards) {
        const c = normalizeWorkflowCard(raw);
        if (c === null) continue;
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        cards.push(c);
      }
      const ids = seen;
      const edges = parsed.edges.filter(
        (e): e is WorkflowEdge =>
          !!e &&
          typeof (e as WorkflowEdge).from === "string" &&
          typeof (e as WorkflowEdge).to === "string" &&
          ids.has((e as WorkflowEdge).from) &&
          ids.has((e as WorkflowEdge).to),
      );
      graph = { cards, edges };
    }
  } catch {
    /* malformed column → empty graph */
  }
  return {
    id: raw.id,
    name: raw.name,
    graph,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
  };
}

/** Serialize a typed graph back to the `graph_json` string the backend stores. */
export function serializeWorkflowGraph(graph: WorkflowGraph): string {
  return JSON.stringify(graph);
}

/** One model in ollama.com's search. The shapes below mirror
 *  `src-tauri/src/ollama_library.rs`; keep them in sync. */
export interface OllamaLibraryEntry {
  /** What `ollama pull` takes: `qwen3.6` or `someone/model`. */
  name: string;
  description: string;
  capabilities: string[];
  sizes: string[];
  /** 0 when the site gives no count (cloud models). */
  pulls: number;
  tag_count: number;
  /** Date of the last update, e.g. `October 30, 2026`. */
  updated_relative: string;
}

export interface OllamaSearchPage {
  models: OllamaLibraryEntry[];
  next: number | null;
  /** Ability filters the site offers; only on the first page. */
  filters: string[];
}

/** One downloadable version of an Ollama model. */
export interface OllamaTag {
  name: string;
  /** `23GB`; empty for versions that run on Ollama's servers. */
  size: string;
  context: string;
  input: string;
  updated: string;
}

/* ── Workflow skills (procedural memory) ─────────────────────────────── */

/**
 * Summary row returned by `workflow_skill_list`. `last_used_at` and
 * `invocation_count` reflect how often the skill has been replayed via
 * `workflow_invoke_skill` — useful for ranking the picker.
 */
export interface SkillSummary {
  id: number;
  name: string;
  description: string;
  last_used_at: number | null;
  invocation_count: number;
}

/**
 * Full skill row returned by `workflow_skill_get`. `steps_json` is the
 * literal SQLite column — a JSON-encoded array of `{tool, args}` step
 * descriptors that the invoker replays through `executeTool`.
 */
export interface SkillFull extends SkillSummary {
  workflow_id: number;
  steps_json: string;
  created_at: number;
}

/* ── Claude Skills (Anthropic-format imported skills) ─────────────────── */

/**
 * Summary row for a Claude Skill — a user-imported Anthropic SKILL.md
 * folder living in the global library. Distinct from `SkillSummary`,
 * which is a per-workflow procedural memory. Claude Skills are mounted
 * by chat-mode agents on demand via `list_claude_skills()` and
 * `load_claude_skill(name)`.
 *
 * `enabled` controls whether the chat agent can see the skill (new imports
 * start disabled); `pinned` puts the skill's whole body into the context of
 * every agent run started in chat and applies its declared tool limit there;
 * other runs that may load skills list it like any other.
 */
export interface ClaudeSkillSummary {
  id: number;
  name: string;
  description: string;
  source_path: string;
  enabled: boolean;
  pinned: boolean;
  /** Free-text grouping label for the Skills & Tools hub. Parsed from the
   *  optional `category:` SKILL.md frontmatter; "General" when absent or for
   *  rows imported before the column existed. */
  category: string;
}

/**
 * Full Claude Skill row returned by `claude_skill_get`. Carries the
 * imported SKILL.md body and the JSON-encoded `allowed_tools` field
 * Anthropic skills declare in their frontmatter. The body is rendered
 * verbatim in the View-Body sub-modal; `allowed_tools_json` is parsed
 * client-side into chips so the user can see what the skill expects.
 *
 * Per the spec, Froglips translates those declared tool names to its
 * own dispatch table at runtime; the chips are informational only.
 */
export interface ClaudeSkillRow extends ClaudeSkillSummary {
  body_md: string;
  allowed_tools_json: string | null;
  imported_at: number;
}

/** A parsed skill folder shown for review before import (nothing written). */
export interface ClaudeSkillPreview {
  name: string;
  description: string;
  body_md: string;
  allowed_tools: string[] | null;
  category: string;
  source_path: string;
  /** SHA-256 of the reviewed SKILL.md; the import refuses if it changed. */
  content_sha256: string;
  /** The stored skill this would replace, when one has the same name. */
  existing: ClaudeSkillRow | null;
}
