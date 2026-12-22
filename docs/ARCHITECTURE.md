# Architecture

Froglips is a Tauri 2 app with a Rust core, a React 19 + TypeScript frontend, and three backends:

1. **Ollama** — external daemon at `127.0.0.1:11434`, HTTP IPC
2. **MLX** — `mlx_lm.server` Python subprocess behind a small bundled guard (`mlx_guard.py`), HTTP IPC on a per-launch loopback port with a per-launch token
3. **Native** — `mistralrs-core` + candle + Metal kernels embedded directly in the Tauri Rust process (no subprocess, no HTTP, no Python)

## High-level diagram

```
┌────────────────────────────────────────────────────────────────┐
│                       Froglips.app                             │
│  ┌───────────────────────┐    ┌─────────────────────────────┐  │
│  │   Frontend (React)    │◀──▶│   Tauri Core (Rust)         │  │
│  │   src/                │IPC │   src-tauri/src/            │  │
│  │                       │    │                             │  │
│  │  ChatWindow + hooks/  │    │  lib.rs   (run/setup only)  │  │
│  │  ModelBrowser + tabs/ │    │  commands/ (IPC adapters)   │  │
│  │  ModelPicker          │    │  agent/   (tools + sandbox) │  │
│  │  MemoryPanel          │    │  history.rs (SQLite + mig.) │  │
│  │  MessageList          │    │  memory.rs (embeddings)     │  │
│  │  ChatInput            │    │  models.rs (list + delete)  │  │
│  │  ParamsPanel          │    │  backend_process.rs (procs) │  │
│  │  WorkflowsPage        │    │  workflows.rs (scheduler)   │  │
│  │  AboutYouModal        │    │  data_backup.rs (export)    │  │
│  │  DiagnosticsPanel     │    │  crash_log.rs / logging.rs  │  │
│  │  lib/agent-loop/      │    │  settings.rs (persistence)  │  │
│  │  lib/memory-client.ts │    │  util.rs (shared helpers)   │  │
│  │  lib/mlx-client.ts    │    │  + tauri-plugin-updater     │  │
│  └───────────────────────┘    └─────────────────────────────┘  │
└────────────────────────┬───────────────────────────────────────┘
                         │ HTTP (OpenAI-compatible)
            ┌────────────┴────────────┐
            │                         │
   ┌────────▼────────┐       ┌────────▼────────┐
   │  mlx_lm.server  │       │  ollama serve   │
   │  (MLX backend)  │       │  (local+cloud)  │
   └─────────────────┘       └─────────────────┘
```

## Process model

Froglips itself is one process (the Tauri binary `local-llm-app`). It spawns and supervises:

- **One model server at a time** — either `mlx_lm.server` or none (Ollama runs on its own as a system service). When the user clicks *Start*, `backend_process.rs` either starts `mlx_lm.server` through the guard in `mlx_server.rs` — scrubbed environment, offline, Seatbelt sandbox when available, free port, secret passed on stdin — and reports ready only once the listener proves it holds that launch's secret, or in Ollama mode just probes that Ollama is listening on `127.0.0.1:11434`. Froglips never stops a server it did not start.
- **Shell subprocesses on demand** via the agent's `run_shell` tool — 30 s timeout by default; on timeout or cancel the command's process group is stopped.

The main process is `tokio` based throughout the Rust side. React state lives in components; no global state manager (no Redux, no Zustand).

## Rust modules

### `lib.rs`

Thin entry point. Holds `run()` / `setup()` only — wires plugins (opener, updater, process), builds the tray menu, registers the `generate_handler!` command list, manages the `ServerHandle` (shared `Arc<ServerState>`), initializes PATH for GUI launches, and restores the persisted workspace root before showing the window. (It used to be a ~1800-line monolith; the command bodies now live in `commands/`.)

### `commands/`

The Tauri command layer — every `#[tauri::command]` wrapper that JS reaches via `invoke`. Each wrapper is a thin IPC adapter delegating to a domain module. Grouped by domain:

- `commands/mod.rs` — shared handle types (`ServerHandle`, `NativeHandle`), input-size limits, the `blocking()` helper that collapses the repeated `spawn_blocking` error-mapping tail.
- `commands/agent.rs` — agent tool commands.
- `commands/server.rs` — backend start/stop/probe.
- `commands/models.rs` — model list / pull / delete.
- `commands/history.rs` — conversation + message persistence.
- `commands/memory.rs` — memory store and recall.
- `commands/mcp.rs` — MCP server management: stdio (`mcp_start_server`) and remote streamable-HTTP (`mcp_start_remote_server`) start/stop, tool listing + `mcp_call_tool`, `mcp_remote_token_status` (whether a token saved under a name is bound to the given URL's origin; account `mcp:<name>` stores `{origin, token}`), `mcp_remove_server` (stop + delete every credential stored for the name), `mcp_oauth_connect`, and `mcp_registry_search` — a cached (5-min TTL, per-source) proxy over the official `registry.modelcontextprotocol.io` registry and PulseMCP, normalized into `McpRegistryEntry { transport, remote_url, package_registry, package_name, stars, … }`.
- `commands/data.rs` — data backup, JSON export, and additive import.
- `commands/workflows.rs` — workflow CRUD, scheduler control, and run history (backs the Workflows canvas).
- `commands/misc.rs` — settings, diagnostics, crash-log read, the diagnostics bundle, and the remaining odds and ends.
- `commands/huggingface.rs` / `commands/modelscope.rs` — model-catalog requests for the Model Browser (and ModelScope card images), made here so they use the proxy and the webview's CSP can stay local-only.
- `commands/updater.rs` — update check and install through the updater plugin with the configured proxy; the webview has no updater permission of its own.

### `net.rs`

Outbound network access: the client factory with the optional proxy from the Privacy panel (no direct fallback; `localhost`, `127.0.0.1`, `::1` and `0.0.0.0` bypass it), the shared address check for web tools, MCP servers and custom backends (`Reach::Public` / `Reach::Lan`), name routing that looks nothing up locally when the proxy resolves names, address-pinned clients, raw TCP through the proxy (`connect_tcp`), the checking SOCKS relay the browser tool's Chrome connects through (`Relay`), a hold that stops everything on this module but loopback while the proxy choice is unknown (kept across launches until the user saves a choice), and streaming body readers with byte caps. A test fails if code elsewhere opens connections of its own, except the exemptions it lists by file and call: loopback probes in `backend_process.rs`, the name lookups `mcp/mod.rs` makes for its address checks when no proxy looks names up (its clients come from this module), and the IMAP session `messaging/email.rs` opens over a stream from `connect_tcp` (the chat connectors' REST clients, websockets, IMAP and SMTP all come from this module). An Ollama service the app did not start is `NOT_PROXIED`, which the Privacy panel shows (`not_proxied_for` adds shell and code connections to the proxy's port while the proxy runs on another machine). The agent's shell and code children get `proxy_env` from `agent/shell.rs::harden_env`, and while a proxy is set their sandbox profile ends with rules that allow connections to this Mac only (plus a remote proxy's port).

### `parse_helper.rs`

Runs the HTML and PDF parsers (web pages, `read_pdf`, RAG ingest, the Ollama library page) in a short-lived child copy of the app binary with memory, CPU-time, wall-clock and output limits and a deny-all sandbox, so a hostile document ends as an error instead of a crash.

### `util.rs`

Shared helpers extracted from the old monolith: `expand_home`, blob/`Vec` conversion, and the xorshift PRNG.

### `agent/`

Agent logic split into a module tree (`agent/fs.rs`, `agent/git.rs`, `agent/shell.rs`, `agent/web.rs`, `agent/code.rs`, `agent/format.rs`, `agent/safe_io.rs`, `agent/system.rs`, `agent/browser.rs`, `agent/fs_watcher.rs`). Pure logic — no Tauri dependency aside from being called by command wrappers. Defines:

- `validate_path` / `resolve_path` — canonicalize, reject `..`, then check against `is_protected_for_read` / `is_protected_for_write` and `within_workspace`.
- `ToolError` enum, JSON-serialized — `not_found`, `permission_denied`, `protected`, `outside_workspace`, `invalid_argument`, `too_large`, `timeout`, `cancelled`, `io`.
- 7 tool functions: `read_file`, `list_dir`, `search_files`, `file_exists`, `edit_file`, `write_file`, `run_shell`.
- `WORKSPACE_ROOT: RwLock<Option<PathBuf>>` — global optional sandbox.
- `SHELL_HANDLES: Mutex<HashMap<String, AbortHandle>>` — per-op cancellation tokens for `run_shell`.
- `classify_shell_risk` — heuristic for visibly destructive patterns. Drives UI badging only, not a security boundary.

### `history.rs`

SQLite via `rusqlite` + `r2d2` connection pool (max 4 connections, `PRAGMA busy_timeout=5000`, `journal_mode=WAL`). Core tables: `conversations` and `messages`.

**Schema migration ladder.** Ad-hoc per-column migrations have been replaced by a numbered `user_version` ladder. Each step is transactional and idempotent, and a fresh database and an old one converge on the same schema by running every step at or above their current `user_version`. The `conversations` table now carries `params` (per-conversation model parameter overrides as a JSON string), `pinned`, and `tags` (a JSON-array string) columns; message-content search queries `messages` directly rather than only conversation titles. Soft-deletion backs the conversation-delete undo toast.

**Corruption recovery.** On startup, before opening the pool, the app runs `PRAGMA integrity_check`. If the database is corrupt it is quarantined (renamed with a timestamp suffix) and a fresh one is created, so a damaged file degrades to a clean start instead of a permanent panic.

### `crash_log.rs` / `logging.rs`

`crash_log.rs` installs a process-global panic hook that appends timestamped panic records with backtraces to `~/.local-llm-app/crash.log` (size-capped and rotated, never networked). The `read_crash_log` command exposes the file for the Diagnostics-panel crash-log viewer.

`logging.rs` configures a rolling on-disk `app.log` via `tracing`. Together with the crash log and redacted settings, it feeds the export-diagnostics-bundle command (`commands/misc.rs`) that produces a single shareable bug-report archive.

### `data_backup.rs`

Data durability and portability: an online SQLite backup command, a versioned JSON export of conversations + messages + memory, and an additive import that remaps row ids inside a single transaction so importing never collides with existing data. Surfaced through `commands/data.rs` in the Diagnostics panel.

### `memory.rs`

Embedding cache (`RwLock<Option<HashMap<i64, Vec<f32>>>>` with double-checked lock). Cosine similarity search. `find_duplicate` checks both the active cache and a pending-DB scan. Dimension consistency guard rejects mixed-dim embeddings (otherwise dot products would silently underflow).

### `rag.rs` / `embedder.rs`

Project RAG — local-folder ingestion plus search, surfaced to the agent as `search_project_knowledge`. `rag.rs` owns the corpus tables, chunking (structure-aware, with overlap), the ingest pipeline (per-corpus lock; unchanged files take a copy-forward fast path so re-indexing is cheap), and the staleness check that backs the **Stale** badge in the UI.

**Embedder (`embedder.rs`).** The text vectorizer is pluggable, and each corpus records which embedder produced its vectors (`rag_corpora.embedder`) so a query is always embedded with the *same* embedder as the corpus it searches — vectors of different models or dimensions are never cross-scored. The intended preference order is:

1. A learned embedding model (`nomic-embed-text`) when an embedding backend is reachable — the same model the memory system standardizes on, so it adds no build/bundle weight.
2. A built-in, dependency-free hashed bag-of-words vectorizer (`hashed-v1`) as the always-works fallback. This is the **daemon-less** path: it keeps RAG fully functional on a zero-dependency install with no embedding daemon, and an in-process learned embedder (e.g. an ONNX `bge-small` via `ort`) is on the roadmap to give daemon-less installs learned-quality recall.

**Retrieval.** Today's scoring is cosine similarity over the chunk vectors. The intended direction is **hybrid retrieval** — combining lexical/keyword signal with vector similarity so exact-token matches (identifiers, error strings) and paraphrase matches both rank well — layered on top of the same corpus schema. Whatever the scoring, the agent-facing tool surface (`search_project_knowledge`) and the on-disk schema are stable, so retrieval quality is swappable without a data migration.

### `models.rs`

Lists MLX (scans HF hub directory, decodes `models--org--name` → `org/name`) and Ollama (parses `ollama list` stdout with 5 s timeout and child-kill on timeout). `delete_mlx_model` canonicalizes the path and verifies containment within the hub root to defeat any symlink escape. `delete_ollama_model` shells `ollama rm`.

### `native_inference.rs` (feature-gated `native-inference`)

Wraps `mistralrs-core` 0.8.1 + candle + Metal. Holds `Arc<MistralRs>` per loaded model. `NativeRuntime::load(model_id)` spawns the heavy HF download + model load on a blocking thread; `chat_stream(messages, opts, on_chunk)` builds a `Request::Normal` with `is_streaming: true`, sends it to mistralrs via `get_sender()`, and forwards `Response::Chunk` deltas through a callback so the Tauri layer can re-emit them as `native-chunk:<op_id>` events. Five Tauri commands (`native_supported`, `native_load_model`, `native_unload_model`, `native_current_model`, `native_chat_stream`) gate access. Falls back to CPU if Metal init fails. Requires full Xcode + Metal Toolchain (`xcodebuild -downloadComponent MetalToolchain`) at build time.

`mistralrs-core` 0.8.1 exposes a real `tools`/`tool_choice` API and returns `tool_calls` in its stream, so the native chat command accepts tool definitions and tool-role messages and collects tool calls from the stream. **Agent mode works on the native backend** alongside Ollama and MLX — see `docs/AGENT_LAYER.md`.

### `workflows.rs`

Agent-orchestration canvas backing. Card definitions (input / agent / tool / output), connections, schedules, run history, and the scheduler tick loop. Migration v9 adds `workflow_card_fired.workflow_id INTEGER` to fix a delete-by-LIKE prefix-collision bug; the column-add helper calls `ensure_workflow_tables(conn)` first so existing v8 DBs that hadn't yet seen the table no longer fail the migration with a missing-table error. Unattended runs are explicit opt-in.

### `backend_process.rs`

Owns the spawned model-server child (formerly `mlx_server.rs`; renamed because it manages both the MLX and Ollama processes). Captures stderr to a 64-line ring buffer (`VecDeque`). An `AtomicU64` generation counter keeps a superseded start from publishing its server, and a request counter lets a newer Start/Stop win over an older one. A crashed MLX server is auto-restarted with bounded retries and backoff; after the cap it gives up with a clear diagnostic, a model the guard refuses (for example one that would run its own Python code) is reported once with its reason and not retried, and a user-initiated stop never triggers a restart. When Ollama is not running, it starts `ollama serve` detached with the proxy in effect and records the process (id and start time) and a hash of that proxy in `ollama-service.json` beside settings.json (`backend_process/ollama_service.rs`, status via `ollama_service_status`). When the proxy setting or the outbound hold changes, at launch, and before a Start or `ollama pull` uses it, a recorded service that is still that `ollama` process but has another proxy is asked to quit (SIGTERM, waiting for the port to close) and started again with the current one; during a hold it stays stopped. A service the app did not start is never stopped. The status also carries `cloud_bypass`: why a chat with an Ollama Cloud model would not go through the proxy now (outbound held, no service listening, the app's own service not yet restarted, or a service the app did not start). Every Ollama chat in the webview first calls `inference-gate.ts::admitOllamaCloudChat`, which lets it through when that is empty, asks once per session and proxy setting when a person can answer (`OllamaCloudRouteHost`), and otherwise refuses with that reason; during a hold it always refuses. The quick prompt refuses natively (`check_ollama_cloud_route`).

### `mlx_server.rs` + `mlx_guard.py`

Launches `mlx_lm.server` through `mlx_guard.py` (embedded in the binary). The guard accepts only requests to `127.0.0.1:<port>` that carry the launch's bearer token, from no origin or the app's own origin (CORS preflight answered for that origin only); pins every request to the model and draft model the app started and refuses adapters; and refuses to load a model that ships its own Python code (`model_file`, remote code). The child runs offline (`HF_HUB_OFFLINE=1`) with a scrubbed environment, binds port 0, and exits when the app's stdin pipe closes. The webview, quick prompt and native code get the base URL and token from the `mlx_endpoint` command; the token never appears in process arguments, logs or diagnostics. A model that is still partly downloaded is completed (through the configured proxy) before the server starts.

### `settings.rs`

JSON file at `~/Library/Application Support/Froglips/settings.json`. Stores `workspace_root` and other persisted prefs. Custom-backend (and MCP remote) API keys and local MCP server variable values (account `mcp_env:<name>`, bound to the server's command, arguments and full set of variables) are kept out of this file whenever the Keychain or the `0600` `secrets.json` can hold them — by default they live in the **macOS login Keychain** (in-process Security.framework, account → key; ACL binds to the stable notarized signature), redacted from the settings blob returned to the webview. A sibling `0600` `secrets.json` is the fallback: older file-stored keys auto-migrate into the Keychain on first read, a Keychain failure falls back to the file so a key is never lost, and `FROGLIPS_SECRETS_FILE=1` forces the file. If neither can be written (or, for local server variables, the stored copy cannot be read when new values are saved), a custom-backend key, saved API key or variable value stays in this file (it is `0600`) so it is never lost; either way the webview receives only a marker. Load on startup, save on change. (Keys briefly used the file because *ad-hoc* re-signed builds reset the Keychain ACL and re-prompted; a stable notarized Developer ID signature removes that, so the Keychain is the default again.)

### `mcp/mod.rs` (native remote transport)

The MCP client abstracts over a `Transport` enum with two arms behind one `ServerHandle` + RPC path:

- **`Stdio`** — line-delimited JSON-RPC over a spawned child (env stripped to a safe allowlist, dynamic-linker keys rejected; saved variable values resolved natively from the Keychain (or its file fallback) for the same command, arguments and variables only, every stored variable given back as the marker).

`mcp/trust.rs` records, per server, the launch the user confirmed in a native dialog (`LocalLaunch::identity`: a hash of command, args and every variable with its value after the Keychain values are filled in, or the remote URL) and the hash of the tool list accepted for it. `start_server` / `start_remote_server` refuse an unconfirmed launch, so the launch-time autostart only starts confirmed ones. A tool list whose hash differs from the accepted one marks the server `changed`: `list_tools` and `call_tool` refuse it until `mcp_accept_tools` accepts the list shown by `mcp_review_tools`.
- **`Remote`** — the MCP **streamable-HTTP** transport: one HTTP POST of the JSON-RPC envelope per request; the reply is a single JSON object or an SSE stream (`parse_sse_for_id` correlates by request id, accepts string ids). The server's `Mcp-Session-Id` is captured on `initialize` and echoed afterward; an optional bearer token (Keychain, or the `secrets.json` fallback; never logged) authenticates; teardown best-effort `DELETE`s the session. Bodies are read chunk-bounded against `MAX_RESULT_BYTES`.

Remote endpoints are **SSRF-guarded and DNS-pinned** on the shared route in `net.rs`: `validate_remote_url` does a cheap scheme + literal-IP + metadata-hostname check, then `build_client_pinned` takes `net::route_to` (or `net::route_over` with the addresses discovery already checked) and `net::pinned_client_builder`. A name looked up on this Mac (no proxy, or a `socks5://` proxy) has every address checked against blocked space (link-local incl. `169.254.169.254`, unspecified, multicast, Alibaba's `100.100.100.200`) and the client pinned to exactly those addresses, closing the rebind TOCTOU; a `socks5h://` or `http://` proxy is given the name and nothing is looked up here. Without a proxy, loopback and LAN servers the user typed stay allowed; under a proxy only public addresses are reached and a LAN server is refused, never reached directly. Both transports share `finish_start` (initialize → `notifications/initialized` → `tools/list`, 256-tool cap, prompt-injection sanitization of tool names/descriptions/schema strings) and register in the global `REGISTRY`.

## Frontend modules

### `ChatWindow.tsx` + `src/hooks/` + extracted components

`ChatWindow.tsx` owns conversation state and coordinates plain streaming vs the agent loop. It has been decomposed from a ~1300-line component to ~610 lines:

- The **send pipeline** moved into a `useChatSend` hook — the whole "persist user message → recall memory → stream or run agent → persist assistant message → extract facts" flow, which also fixed a stale-closure lint. A `useEvent` hook replaces the old render-time ref-mutation pattern.
- The four near-identical confirmation modals collapsed into one `ConfirmDialog`.
- The agent toolbar, agent settings panel, and export menu are extracted as `AgentToolbar`, `AgentSettingsPanel`, and `ExportMenu` components.
- `EmptyChatLanding` replaces the blank chat surface with clickable example prompts.
- `ParamsPanel` edits per-conversation model parameters; `ContextMeter` shows live context usage by the composer.

Incidental concerns remain in focused hooks under `src/hooks/`:

- `useChatSend` — the send pipeline (above).
- `useAgentSettings` — agent preset, allowlist, approval flags, commands approved for the session.
- `useCitationOpener` — workspace-confined citation-chip file opens; asks the backend for the real file first and confirms it once per file.
- `useApprovalQueue` — tool approvals, one at a time, answered by id (`ToolApprovalDialog`).
- `AskUserHost` — questions from agent runs in this window (`lib/agent-loop/ask-user.ts`).
- `useQuickPromptToast` — quick-prompt completion toast.
- `usePlatformChrome` / `useWindowGeometry` — window chrome and geometry.
- `useTauriEvent` — shared Tauri event-listener boilerplate, adopted across components that previously hand-rolled it.

`ChatWindow` still holds the race-safety primitives (`convRef`, `streamConvId` + `isStreamConvActive()`, `abortRef: AbortController`) and exposes a typed `send()` / `resend()` pair (the latter backing the edit-message feature).

### `lib/conversation-params.ts` / `lib/conversation-tags.ts`

`conversation-params.ts` decodes/encodes the `conversations.params` JSON string into a typed `ConversationParams` (temperature / top-p / max-tokens / system-prompt). Every field is independently nullable; a `null` field or absent params means "use the backend default", and bad or partial JSON degrades to all-null rather than throwing — a corrupt column must never break sending a chat. `conversation-tags.ts` similarly decodes/encodes the `tags` JSON-array string defensively (dedup, trim, case-insensitive).

### `lib/agent-loop/`

The tool-calling loop, split into focused modules:

- `runner.ts` — the iteration loop itself (`pushToolResult` and predicate helpers extracted out). Also enforces a consecutive-tool-error budget that stops the loop after repeated failures instead of burning every iteration.
- `agent-chat.ts` — the backend-aware chat primitive: dispatches the LLM call to Ollama (NDJSON `/api/chat`), MLX (OpenAI-compatible `/v1/chat/completions` with `tools`), or Native (in-process `mistralrs` tool-calling). **Agent mode is supported on all three backends.** The three backends share one resolved per-backend chat config so behaviour is consistent.
- `context-manager.ts` — budgets the message array against the model's context size before each call: oversized tool results are truncated in the sent copy and the oldest turns collapse into a synthetic summary, while the system prompt is always kept.
- `dispatch.ts` — tool dispatch, plus the split-out `url-safety.ts`, `dry-run.ts`, and `diff.ts` modules.
- `ollama-client.ts` / `stream-types.ts` — Ollama client and shared streaming types.
- `subagent.ts`, `system-prompt.ts`, `tools.ts`, `mcp-tools.ts`, `types.ts`, `tool-call-merge.ts`.

Per iteration:

1. POST `messages + tool defs` to `/api/chat` (stream=false)
2. Read `prompt_eval_count` + `eval_count` → accumulate token metrics
3. If response has `tool_calls`:
   - Dedupe: if all calls repeat the last 3 turns, inject `duplicate_call` hint and continue
   - For each call: parse args, permission check (`permissions.ts`: allowlist, tools/MCP servers switched off, Computer Use), dangerous-tool confirmation (or session approve-all / remembered routine command, `approvals.ts`), and a confirmation for requests to sites the user did not name once the run holds local or untrusted content (`egress.ts`)
   - Execute via `executeTool`, which applies the permission check and request rule again, then calls the Tauri command
   - Append the result as a `role: "tool"` message
4. If no `tool_calls`: that's the final answer — return.

Retries Ollama 5xx + network errors twice with 500/1000 ms backoff. Aborts cleanly on `signal.aborted`.

### `lib/agent-presets.ts`

`AgentPreset` shape with `allowedTools` + `systemPromptOverride`. Four built-ins + room for user-defined ones (`agent.presets.custom` in localStorage). Active preset id in `agent.activePresetId`.

### `lib/memory-client.ts`

Embeddings via Ollama (`/api/embeddings` w/ `nomic-embed-text`). 16-entry LRU cache keyed by `model:trimmedContent`. Availability TTL 60 s when up, 5 s when down. `formatRecallBlock` wraps memories in `<memory>` tags with `<` HTML-escaped (defense against prompt injection that closes the block).

### `lib/mlx-client.ts`

`streamChat()` async generator over the OpenAI-compatible `/v1/chat/completions` endpoint with `stream: true`. Handles abort signal. 30 s connect timeout via `withTimeout(signal, ...)` so a hung daemon can't wedge the UI.

### `lib/native-client.ts`

`streamNativeChat()` async generator that subscribes to `native-chunk:<op_id>` Tauri events for each token delta, drains via an internal queue, and yields `{delta, done}` chunks. Drop-in replacement for `streamChat()` — `ChatWindow` picks branches by `status.backend === "native"`. Listeners cleaned up in `finally`.

### `lib/markdown.ts`

`renderMarkdown(md)` pipes user/assistant content through `marked` (GFM enabled) and `highlight.js` (20+ languages registered) for syntax highlighting, then through DOMPurify with a strict tag + attribute allowlist. Custom `afterSanitizeAttributes` hook blocks `javascript:` / `vbscript:` / `data:` hrefs and forces `target="_blank" rel="noopener noreferrer"` on anchors. All `dangerouslySetInnerHTML` callers in MessageList go through this single sanitization path.

### `components/MessageList.tsx`

Renders the chat transcript. The wrapper owns the scroll container, the rAF-coalesced autoscroll-to-bottom effect, and the streaming bubble. The persisted-row list and pin state live in a memoized `<MessageHistory>` subtree pulled out of the wrapper so streaming-text re-renders (~60 Hz during a reply) don't walk + diff every row each frame — only the live `<StreamingMessage>` re-renders. `.message-list` declares `contain: layout paint` + `overscroll-behavior: contain`; the scroll listener is registered passively with a rAF-coalesced stick check; autoscroll-to-bottom is throttled to every third rAF tick while streaming. Result: scroll stays responsive against long histories during streaming.

`MessageList` also caps initially-rendered rows at the most recent `WINDOW_SIZE = 150` and gates the rest behind an explicit "Show earlier messages" control (the newest messages — the ones that stream and that autoscroll targets — are always fully rendered).

### `components/McpView.tsx`

Top-level **Tools** (MCP) surface — two tabs. **Installed**: the configured server set (settings.json is authoritative; `localStorage` keeps only a name/transport/enabled index for first paint), each with a live status dot, stdio/remote badge, tool chips, and start/stop/remove; start dispatches to `mcp_start_server` (stdio) or `mcp_start_remote_server` (remote). **Browse**: searches the Official registry and PulseMCP via `mcp_registry_search`, rendering `McpRegistryEntry` cards; one-click **Add** maps a package entry to a stdio launch (`npx -y <pkg>` / `uvx <pkg>`) or opens the prefilled form for remote endpoints.

### `App.tsx` nav (`NAV_ITEMS` / `ViewNav` / `ViewId`)

`ViewId` is `"chat" | "workflows" | "knowledge" | "mcp" | "roundtable"`. The view switcher is a **stacked, full-width sidebar button list** (`ViewNav`, driven by `NAV_ITEMS`) rather than the old horizontal segmented control, which clipped once there were several views. `mcp` lazy-loads `<McpView>` and `roundtable` lazy-loads `<RoundtableView>`, each wrapped in an `ErrorBoundary`. `App` also wraps its tree in a `RoundtableRunProvider` (alongside `WorkflowRunProvider`) so a Roundtable run's state survives view navigation.

### `components/AboutYouModal.tsx` + `lib/user-profile.ts`

Structured user profile stored on this Mac (name / occupation / location / about / response-style + an enabled toggle). `formatUserProfile` renders the enabled profile as a system-prompt block (framed as context the model has, not something to repeat back), which `useChatSend` prepends to chats with a model on this Mac, and to chats with a cloud model or a model on another machine only when it is switched on in **Privacy → Sharing with cloud models** (off by default). The workflow runner **intentionally does NOT inject** the profile — workflow agents are task-focused and some models (kimi-k2.6:cloud in particular) were observed picking the profile's name as a literal filename when the card prompt mentioned a file destination. Stored under `settings.user_profile`. Saving with any field filled auto-enables the profile (foot-gun fix — the original required two clicks).

### `lib/auto-continue.ts` + `components/ContextRolloverBanner.tsx`

When estimated context use crosses ~85% of the active model's window (resolved via `lib/model-context-lookup.ts`, which hits Ollama `/api/show` for the real `Modelfile num_ctx` / `model_info[*.context_length]`, cached per `(backend, model)`), a banner above the composer counts down 5 s, then summarizes prior turns via the active backend and forks the conversation into a fresh "Continued: …" child seeded with the summary as a system message. The countdown is gated on `backendReady = status?.running && status.model` so it can't fire while the backend is stopped.

### `components/ToolHistory.tsx`

Slide-out panel listing every tool call in the current conversation. Walks message history, pairs `assistant.tool_calls` entries with their matching `role: "tool"` results by `tool_call_id`, and displays each with an ok/err status badge + collapsible args + JSON result.

### `lib/tauri-api.ts`

Typed `invoke()` wrapper. Single object `api` with all backend commands as methods.

## Data flows

### Sending a message (MLX mode)

```
ChatInput.onSend
  → ChatWindow.send()
    → api.addMessage(user)                    // persist
    → recall() → formatRecallBlock()          // memory inject
    → mlx-client.streamChat() (yields chunks) // backend
    → setStreaming(acc) on each chunk         // UI update
    → api.addMessage(assistant) on done       // persist final
    → extractFacts() → saveMemory() (queue/direct mode)
```

### Sending a message (agent mode)

```
ChatInput.onSend
  → ChatWindow.send()
    → api.addMessage(user)
    → recall() → formatRecallBlock()
    → runAgentLoop({...})
       LOOP:
       → POST /api/chat with tools
       → if tool_calls:
            for each: confirm? → invoke agent_* → push tool message
            continue
       → else: return final text
    → api.addMessage(assistant, finalText)
    → extractFacts() → saveMemory()
```

### Pulling a model

```
ModelBrowser.pull()
  → api.pullOllamaModel(name) or api.pullHfModel(repo)
    → tauri command spawns `ollama pull` or `huggingface-cli download`
       (1800 s timeout, kill_on_drop)
  → refreshInstalled() — re-fetches the installed list
  → onPulled() — bubbles up to ChatWindow to refresh the dropdown
```

## Security boundaries

| Threat | Mitigation |
|---|---|
| Path traversal (`../../etc/passwd`) | `resolve_path` rejects `..` explicitly + canonicalizes via `fs::canonicalize` |
| Symlink escape (`/tmp/link → /etc/passwd`) | Canonical path checked against protected list and workspace root, then opened with `O_NOFOLLOW_ANY` (`agent/safe_io.rs`) so a link swapped in later is refused |
| Repository-named programs (hooks, filters, diff/textconv, signing, fsmonitor) | Git tools override them by config, refuse discovered bare repos, and run git under a Seatbelt profile allowing no other program; `.git` contents write-blocked for file tools |
| Reading credentials | `is_protected_for_read` blocks `.env*`, `credentials*`, key and token file names, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.tauri`, Keychains, Cookies, token stores, password managers, histories, browser profiles, sudoers, TCC; names are folded the way macOS compares them |
| Writing to system paths | `is_protected_for_write` adds `/System`, `/etc`, `/private/etc`, and the manifest's `runsLater` inventory of what programs outside the sandbox later run or load: LaunchAgents/Daemons and other login items, cron/`at` tables, shell/editor/tool startup files (and compiled `.zwc` files anywhere), what startup files and git config name (`PATH`/`fpath` folders, sourced files, includes, hooks), toolchains and version managers, program folders in home, the Homebrew, `/usr/local` and MacPorts prefixes (but `var`), `/Applications`, `~/Applications`, model stores; folders above a protected entry can't be moved or removed |
| Destructive shell | `classify_shell_risk` flags `rm -rf /`, `mkfs`, `dd of=/dev/`, `:(){:|:&};:`, fork-bombs, `sudo`, `curl … | sh` — UI shows red banner |
| Prompt injection from file content | `<` HTML-escaped in `formatRecallBlock` so a `<memory>` tag in user data can't close ours |
| Tampered update binary | Minisign signature verified against embedded public key before install |
| Memory writes containing secrets | `SECRET_PATTERNS` regex blocklist on extraction (AWS/OpenAI/GitHub/Slack/JWT/labeled hex/bearer) |
| External URL opening (`open_external`) | Any `http(s)` URL with a valid host (the old host allowlist was removed so registry/model links resolve); non-http schemes rejected |
| MCP remote SSRF / DNS-rebinding | `validate_remote_url` + the shared `net::route_to` / `route_over` route: a name looked up here (no proxy or `socks5://`) has its addresses checked (link-local incl. `169.254.169.254`, unspecified, multicast, Alibaba `100.100.100.200`) and the client pinned to them; name-resolving proxies get the name; public-only reach and LAN servers refused under a proxy |
| MCP remote response flooding | Chunk-bounded body read against `MAX_RESULT_BYTES`; 256-tool-per-server cap; tool name/description/schema sanitized for prompt injection |
| Cloud API keys (custom backends, MCP remotes), MCP server variables | macOS Keychain by default (account → key, e.g. `mcp:<name>`, `mcp_env:<name>`; ACL bound to the notarized signature), `0600` `secrets.json` fallback w/ auto-migration (a custom-backend key or server variable that cannot be stored there stays in the `0600` settings.json); read server-side per request, redacted from the settings the webview receives + logs |
| Approved-but-malicious `run_shell`/`run_code` | Default-on Seatbelt (`sandbox-exec`) profile from the manifest that denies read/write/connect in credential rows, writes to startup files, Python startup-code entries and system paths, replacing a link that leads to one, renaming their parent folders, the SSH agent, and `open`/AppleScript/cron/`at`; env-scrub; process-group kill on timeout/cancel; `RLIMIT_FSIZE`/no-core. Without a working sandbox the shell, code and AppleScript tools don't run. It reduces the risk; the per-call approval stays the main boundary |
| Subprocess leaks | Agent shell and code commands have timeouts and their process group is stopped on timeout/cancel; many other children use `kill_on_drop(true)`; the Ollama service is left running after the app quits on purpose |

## Configuration

| Setting | Where | Default |
|---|---|---|
| Workspace root | `~/Library/Application Support/Froglips/settings.json` | None |
| Per-conversation model params | `conversations.params` column (SQLite, JSON) | None (backend default) |
| Conversation pin / tags | `conversations.pinned` / `conversations.tags` columns | Unpinned / no tags |
| Agent allowlist (per-conv override) | `localStorage["agent.allowlist"]` | All enabled |
| Active preset | `localStorage["agent.activePresetId"]` | `general` |
| Custom presets | `localStorage["agent.presets.custom"]` | None |
| Memory mode | `localStorage["froglips.memoryMode"]` | `manual` (shown as Suggest) |
| Crash log | `~/.local-llm-app/crash.log` | (created on first panic) |
| App log | rolling on-disk `app.log` | (created at startup) |
| Updater pubkey | `tauri.conf.json` | (embedded) |
| Updater endpoint | `tauri.conf.json` | GitHub Releases `latest.json` |
| Updater privkey | `~/.tauri/froglips.key` | (generated) |

Settings-file writes are atomic (write to a temp file, then rename) so a crash mid-write can't truncate `settings.json`.

## Build artifacts

```
src-tauri/target/release/bundle/
├── macos/
│   ├── Froglips.app/                       # Installable bundle
│   ├── Froglips.app.tar.gz                 # Updater asset
│   └── Froglips.app.tar.gz.sig             # Minisign signature
└── dmg/
    └── Froglips_<version>_aarch64.dmg      # Distributable DMG
```

The GitHub Release carries six assets: the updater archive (`.app.tar.gz`) and its `.sig`, the DMG, `latest.json` (the manifest the updater queries), `SHA256SUMS` and its signature `SHA256SUMS.minisig`. The `.app` folder itself is not uploaded.
