# Architecture

Froglips is a Tauri 2 app with a Rust core, a React 19 + TypeScript frontend, and three local backends, plus custom OpenAI-compatible backends (OpenRouter, a model served by llmpm, and others the user adds) reached through `custom_backend.rs`:

1. **Ollama** — daemon at `127.0.0.1:11434`, HTTP IPC
2. **MLX** — a Python subprocess, `mlx_lm.server` or for the model types only it knows `mlx_vlm.server`, behind a small bundled guard (`mlx_guard_base.py` with `mlx_guard.py` or `mlx_vlm_guard.py`), HTTP IPC on a per-launch loopback port with a per-launch token
3. **Native** — `mistralrs-core` + candle + Metal kernels embedded directly in the Tauri Rust process (no subprocess, no HTTP, no Python)

## High-level diagram

```
┌────────────────────────────────────────────────────────────────┐
│                       Froglips.app                             │
│  ┌───────────────────────┐    ┌─────────────────────────────┐  │
│  │   Frontend (React)    │◀──▶│   Tauri Core (Rust)         │  │
│  │   src/                │IPC │   src-tauri/src/            │  │
│  │                       │    │                             │  │
│  │  ChatWindow + hooks/  │    │  lib.rs   (run/setup)       │  │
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
                         │ HTTP (loopback)
            ┌────────────┴────────────┐
            │                         │
   ┌────────▼────────┐       ┌────────▼────────┐
   │ mlx_lm / mlx_vlm│       │  ollama serve   │
   │  (MLX backend)  │       │  (local+cloud)  │
   └─────────────────┘       └─────────────────┘
```

## Process model

Froglips itself is one process (the Tauri binary `local-llm-app`). It spawns and supervises:

- **One MLX server at a time** — when the user clicks *Start*, `backend_process.rs` starts `mlx_lm.server`, or `mlx_vlm.server` for a model type only mlx-vlm knows, through the guard in `mlx_server.rs` — scrubbed environment, offline, Seatbelt sandbox when it works there (otherwise it starts without one and logs a warning), free port, secret passed on stdin — and reports ready only once the listener proves it holds that launch's secret.
- **Ollama** — in Ollama mode the app probes `127.0.0.1:11434`; if nothing listens there it starts `ollama serve` detached, and that service keeps running after Froglips quits. Before using it, the app checks that every process of this user seen listening where a connection there can land, and the one that takes a test connection, is `ollama`, installed where the shell sandbox cannot change it and not running under a sandbox (`listener.rs`; the same check runs right before each request to Ollama, and before each request to a custom backend or remote MCP server on this Mac). Froglips never stops a server it did not start.
- **One job at a time that makes a copy of a model without its refusals** — `abliterate.rs` runs `abliterate.py` in the Python of the MLX server that knows the model, with the same environment, sandbox and guard against model code, plus write access to the folder of the new copy. A finished copy is moved into the Hugging Face cache; a stopped or failed one is deleted.
- **One `llmpm serve` child at a time** — started from `commands/llmpm.rs` for the llmpm model source, separate from the MLX server, and stopped with the app.
- **Shell subprocesses on demand** via the agent's `run_shell` tool — 30 s timeout by default; when the command ends, times out or is cancelled, every process it started is stopped (`agent/cage.rs`).

The main process is `tokio` based throughout the Rust side. React state lives in components; no global state manager (no Redux, no Zustand).

## Rust modules

### `lib.rs`

Entry point. `run()` wires the plugins (opener, updater, process, dialog, global shortcut), registers the `generate_handler!` command list, manages the `ServerHandle` (shared `Arc<ServerState>`), the native handle and the llmpm state, and ends everything the app started when it quits. A few small helpers live here too: the shutdown signal and the PATH used for GUI launches. The command bodies live in `commands/`.

### `startup.rs`

What happens once at launch: `restore_settings` puts the saved settings in force before anything is sent (proxy, ports held back from the sandbox, write folders), `restore_workspace` opens the saved folder, `start_mcp_servers` starts the configured servers side by side, and `set_up` shows the main window where it was, starts the schedulers, the shortcut and the menu bar icon, and runs `ServerWatch`, which starts a crashed or unresponsive MLX server again a few times and then gives up.

### `commands/`

The Tauri command layer — every `#[tauri::command]` wrapper that JS reaches via `invoke`. Each wrapper is a thin IPC adapter delegating to a domain module. Grouped by domain:

- `commands/mod.rs` — shared handle types (`ServerHandle`, `NativeHandle`), input-size limits, the `blocking()` helper that collapses the repeated `spawn_blocking` error-mapping tail.
- `commands/agent.rs` — agent tool commands.
- `commands/server.rs` — backend start/stop/probe.
- `commands/models.rs` — model list / pull / delete.
- `commands/history.rs` — conversation + message persistence.
- `commands/memory.rs` — memory store and recall.
- `commands/mcp.rs` — MCP server management: stdio (`mcp_start_server`) and remote streamable-HTTP (`mcp_start_remote_server`) start/stop, tool listing + `mcp_call_tool`, `mcp_remote_token_status` (whether a token saved under a name is bound to the given URL's origin; account `mcp:<name>` stores `{origin, token}`), `mcp_remove_server` (stop, then delete the saved token, the OAuth grant and the trust record for the name; saved variable values are deleted when the server leaves the saved settings), `mcp_oauth_connect`, and `mcp_registry_search` — one page of the official `registry.modelcontextprotocol.io` registry for a search text, normalized into `McpRegistryEntry { transport, remote_url, package_registry, package_name, package_args, env_required, … }`.
- `commands/data.rs` — data backup, JSON export, and additive import.
- `commands/workflows.rs` — workflow CRUD and run history (backs the Workflows canvas).
- `commands/misc.rs` — settings, diagnostics, crash-log read, the diagnostics bundle, and the remaining odds and ends.
- `commands/huggingface.rs` / `commands/modelscope.rs` — model-catalog requests for the Model Browser (and ModelScope card images), made here so they use the proxy and the webview's CSP can stay local-only.
- `commands/updater.rs` — update check and install through the updater plugin with the configured proxy; the webview has no updater permission of its own.

### `net.rs`

Outbound network access: the client factory with the optional proxy from the Privacy & safety panel (no direct fallback; loopback addresses and names, the same rule that lets a stored key travel over plain http (`net::is_loopback_host`: `127.0.0.0/8`, `::1` in any written form, `localhost` and `*.localhost`), bypass it), the shared address check for web tools, MCP servers and custom backends (`Reach::Public` / `Reach::Lan`), name routing that looks nothing up locally when the proxy resolves names, address-pinned clients, raw TCP through the proxy (`connect_tcp`), the checking SOCKS relay the browser tool's Chrome connects through (`Relay`), a hold that stops everything on this module but loopback while the proxy choice is unknown (kept across launches until the user saves a choice), and streaming body readers with byte caps. A test fails if code elsewhere opens connections of its own, except the exemptions it lists by file and call: loopback probes in `backend_process.rs` and `listener.rs`, the name lookups `mcp/mod.rs` makes for its address checks when no proxy looks names up (its clients come from this module), and the IMAP session `messaging/email.rs` opens over a stream from `connect_tcp` (the chat connectors' REST clients, websockets, IMAP and SMTP all come from this module). `NOT_PROXIED` lists what still connects directly, which the Privacy & safety panel shows: model downloads through an Ollama service the app did not start, apps an agent AppleScript tells to connect, and dictation through Apple's speech service (`not_proxied_for` adds shell and code connections to the proxy's port while the proxy runs on another machine). While no proxy is set, programs the app starts and the Native engine's own downloader follow their own proxy settings. The agent's shell and code children get `proxy_env` from `agent/shell.rs::harden_env`, and while a proxy is set their sandbox profile adds rules that allow connections to this Mac only (plus a remote proxy's port).

### `parse_helper.rs`

Runs the HTML and PDF parsers (web pages, `read_pdf`, RAG ingest, the Ollama library page) in a short-lived child copy of the app binary with memory, CPU-time, wall-clock and output limits and a deny-all sandbox, so a hostile document ends as an error instead of a crash.

### `util.rs`

Shared helpers: `expand_home`, `app_state_dir` (`~/.local-llm-app`), blob/`Vec` conversion, `read_capped`, and the xorshift PRNG.

### `agent/`

Agent logic split into a module tree (`agent/fs.rs`, `agent/git.rs`, `agent/shell.rs`, `agent/web.rs`, `agent/code.rs`, `agent/format.rs`, `agent/safe_io.rs`, `agent/system.rs`, `agent/browser.rs`, `agent/computer.rs`, `agent/extras.rs`, `agent/fs_watcher.rs`, `agent/injection_scan.rs`, `agent/snapshot.rs`, `agent/workspace.rs`). Pure logic — no Tauri dependency aside from being called by command wrappers. Defines:

- `validate_for_read` / `validate_for_write` (and `validate_for_removal` / `validate_for_placement` for deletes and moves) on top of `resolve_path` — canonicalize, reject `..`, then check against `is_protected_for_read` / `is_protected_for_write` and `within_workspace`. Writes also refuse `.git` contents and check the project policy.
- `ToolError` enum, JSON-serialized — `not_found`, `permission_denied`, `protected`, `outside_workspace`, `invalid_argument`, `too_large`, `timeout`, `cancelled`, `io`.
- The file tool functions (`read_file`, `read_files`, `list_dir`, `search_files`, `file_exists`, `edit_file`, `multi_edit`, `write_file`, `write_files`, `apply_patch`, `move_path`, `copy_path`, `delete_path`, and others) and the shell runners (`run_shell`, `run_code`); `docs/AGENT_LAYER.md` lists them all.
- `agent/workspace.rs` — one lock holds the workspace root (unset, set, or configured but unavailable) together with the live runs, so the root cannot change while a run is in flight. Unset means the home folder without its settings area; unavailable means the file tools reach nothing. The root bounds the file tools; shell commands start in a chosen root by default, but what they can reach is limited by the sandbox, not by the workspace.
- `SHELL_HANDLES: Mutex<HashMap<String, AbortHandle>>` — per-op cancellation tokens for `run_shell`.
- `classify_shell_risk` — heuristic for visibly destructive patterns. Drives the confirmation badges and the refusal of destructive or piped-from-network calls in auto-approved Flow cards; not a security boundary.

### `history.rs`

SQLite via `rusqlite` + `r2d2` connection pool (max 16 connections, `PRAGMA busy_timeout=5000`, `journal_mode=WAL`). Core tables: `conversations` and `messages`.

**Schema migration ladder.** Ad-hoc per-column migrations have been replaced by a numbered `user_version` ladder. Each step is transactional and idempotent, and a fresh database and an old one converge on the same schema by running every step above their current `user_version`. The `conversations` table now carries `params` (per-conversation model parameter overrides as a JSON string), `pinned`, and `tags` (a JSON-array string) columns; message-content search queries `messages` directly rather than only conversation titles. The conversation-delete undo toast hides the row and sends the delete 5 s later from the frontend; Undo cancels it before anything is deleted.

**Corruption recovery.** On startup, before opening the pool, the app runs `PRAGMA integrity_check`. If the database is corrupt it is quarantined (renamed with a timestamp suffix) and a fresh one is created, so a damaged file degrades to a clean start instead of a permanent panic.

### `crash_log.rs` / `logging.rs`

`crash_log.rs` installs a process-global panic hook that appends timestamped panic records with backtraces to `~/.local-llm-app/crash.log` (size-capped and rotated, never networked). The `read_crash_log` command exposes the file for the Diagnostics-panel crash-log viewer.

`logging.rs` configures an on-disk log via `tracing`: `~/.local-llm-app/app.<date>.log`, rolled daily, the newest 5 kept. Together with the crash log and redacted settings, it feeds the export-diagnostics-bundle command (`commands/misc.rs`) that produces a single shareable bug-report archive.

### `data_backup.rs`

Data durability and portability: an online SQLite backup command, a versioned JSON export of conversations + messages + memory, and an additive import that remaps row ids inside a single transaction so importing never collides with existing data. Surfaced through `commands/data.rs` in the Diagnostics panel.

### `memory.rs`

Embedding cache (`RwLock<Option<HashMap<i64, Vec<f32>>>>` with double-checked lock). Vector search uses the `vec0` KNN index when it is usable for the query's dimension, otherwise a linear cosine scan over the cache. `find_duplicate` uses `vec0` the same way, or falls back to the active cache plus a pending-DB scan. Dimension consistency guard rejects mixed-dim embeddings (otherwise dot products would silently underflow).

### `rag.rs` / `rag/ingest.rs` / `embedder.rs`

Project RAG — local-folder ingestion plus search, surfaced to the agent as `search_project_knowledge`. `rag.rs` owns the corpus tables, chunking (structure-aware, with overlap), search, and the staleness check that backs the **Stale** badge in the UI. `rag/ingest.rs` indexes a folder: one ingest per corpus at a time, unchanged files carry their chunks over so indexing again is cheap, and the new generation replaces the old one in a single transaction.

**Embedder (`embedder.rs`).** The text vectorizer is pluggable, and each corpus records which embedder produced its vectors (`rag_corpora.embedder`) so a query is always embedded with the *same* embedder as the corpus it searches — vectors of different models or dimensions are never cross-scored. The order is:

1. A learned embedding model (`nomic-embed-text`) when the local Ollama service has it — the same model the memory system standardizes on, so it adds no build/bundle weight.
2. A built-in, dependency-free hashed bag-of-words vectorizer (`hashed-v1`) as the always-works fallback. This is the **daemon-less** path: it keeps RAG working on an install with no embedding daemon.

**Retrieval.** Search is hybrid: cosine similarity over the chunk vectors (the `vec0` index when usable, otherwise a linear scan) is fused with BM25 over the FTS5 index `rag_chunks_fts` by Reciprocal Rank Fusion, so exact-token matches (identifiers, error strings) and paraphrase matches both rank well. The FTS index is built on first hybrid search and kept in step during ingest; a corpus without it is searched by vectors only. The agent-facing tool surface (`search_project_knowledge`) and the on-disk schema are the same either way.

### `models.rs`

Lists MLX (scans HF hub directory, decodes `models--org--name` → `org/name`) and Ollama (`GET /api/tags` with a 5 s timeout; when the service is not reachable, parses `ollama list` stdout with a 5 s timeout and child-kill on timeout). `delete_mlx_model` canonicalizes the path and verifies containment within the hub root to defeat any symlink escape. `delete_ollama_model` shells `ollama rm`.

### `native_inference/` (Cargo feature `native-mistralrs`)

Wraps `mistralrs-core` 0.8.1 + candle + Metal. Holds `Arc<MistralRs>` per loaded model. `native_load_model` first finishes the Hugging Face download through the app's proxy-aware downloader and loads from the snapshot folder; only when no proxy is set, outbound is not held and the files are missing does the engine fetch the model with its own downloader. `NativeRuntime::load_from(model_id, source)` runs the model load on a blocking thread; `chat_stream(messages, opts, on_chunk)` builds a `Request::Normal` with `is_streaming: true`, sends it to mistralrs via `get_sender()`, and forwards `Response::Chunk` deltas through a callback so the Tauri layer can re-emit them as `native-chunk:<op_id>` events. The Tauri commands are `native_supported`, `native_load_model`, `native_unload_model`, `native_current_model`, `native_chat_stream` and `native_cancel`, plus `native_download_gguf`, `native_list_gguf_files` and `native_delete_gguf` for GGUF files. Falls back to CPU if Metal init fails. Requires full Xcode + Metal Toolchain (`xcodebuild -downloadComponent MetalToolchain`) at build time.

`mistralrs-core` 0.8.1 exposes a real `tools`/`tool_choice` API and returns `tool_calls` in its stream, so the native chat command accepts tool definitions and tool-role messages and collects tool calls from the stream; Flow cards can run agents on the native backend, but in chat the Agent button is off while a Native model is loaded — see `docs/AGENT_LAYER.md`.

### `workflows.rs`

Agent-orchestration canvas backing. Stores each workflow's graph (a `{cards, edges}` JSON string owned by the frontend; the backend checks its shape and its 1 MiB size cap), run history, and the scheduler tick loop, which reads card schedules and emits a `workflow-trigger` event when a card is due. Migration v9 adds `workflow_card_fired.workflow_id INTEGER` to fix a delete-by-LIKE prefix-collision bug; the column-add helper calls `ensure_workflow_tables(conn)` first so existing v8 DBs that hadn't yet seen the table no longer fail the migration with a missing-table error. Unattended runs are explicit opt-in.

### `backend_process.rs`

Owns the spawned model-server child (the MLX launch itself is in `mlx_server.rs`) and the Ollama service the app starts. Captures stderr to a 64-line ring buffer (`VecDeque`). An `AtomicU64` generation counter keeps a superseded start from publishing its server, and a request counter lets a newer Start/Stop win over an older one. A crashed MLX server is auto-restarted with bounded retries and backoff; after the cap it gives up with a clear diagnostic, a model the guard refuses (for example one that would run its own Python code) is reported once with its reason and not retried, and a user-initiated stop never triggers a restart. When nothing listens on Ollama's port, it starts `ollama serve` detached with the proxy in effect and records the process (id and start time) and a hash of that proxy in `ollama-service.json` beside settings.json (`backend_process/ollama_service.rs`, status via `ollama_service_status`). When the proxy setting or the outbound hold changes, at launch, and before a Start or `ollama pull` uses it, a recorded service that is still that `ollama` process but has another proxy is asked to quit (SIGTERM, waiting for the port to close) and started again with the current one; during a hold it stays stopped. A service the app did not start is never stopped. The status also carries `cloud_bypass`: why a chat with an Ollama Cloud model would not go through the proxy now (outbound held, no service listening, the app's own service not yet restarted, or a service the app did not start). Every Ollama chat in the webview first calls `inference-gate.ts::admitOllamaCloudChat`, which first has the program on Ollama's port checked (`ollama_listener_check`, refusing with its reason) and then lets the chat through when that is empty, asks once per session and proxy setting when a person can answer (`OllamaCloudRouteHost`), and otherwise refuses with that reason; during a hold it always refuses. The quick prompt refuses natively (`check_ollama_cloud_route`).

### `mlx_server.rs` + `mlx_guard_base.py`, `mlx_guard.py`, `mlx_vlm_guard.py`

Launches an MLX server through its guard (embedded in the binary; the base part is the same for both). The app picks the server: it reads the model's type from its `config.json` and takes mlx-lm when the installed one knows that type, else mlx-vlm, else it says that neither does. The guard accepts only requests to `127.0.0.1:<port>` that carry the launch's bearer token, from no origin or the app's own origin (CORS preflight answered for that origin only); pins every request to the model and draft model the app started and refuses adapters; and refuses to load a model that ships its own Python code (`model_file`, remote code). The child runs offline (`HF_HUB_OFFLINE=1`) with a scrubbed environment, binds port 0, and exits when the app's stdin pipe closes. The webview, quick prompt and native code get the base URL and token from the `mlx_endpoint` command; the token never appears in process arguments, logs or diagnostics. A model that is still partly downloaded is completed (through the configured proxy) before the server starts.

### `settings.rs`

JSON file at `~/Library/Application Support/Froglips/settings.json`. Stores `workspace_root` and other persisted prefs. Custom-backend (and MCP remote) API keys and local MCP server variable values (account `mcp_env:<name>`, bound to the server's command, arguments and full set of variables) are kept out of this file whenever the Keychain or the `0600` `secrets.json` can hold them — by default they live in the **macOS login Keychain** (in-process Security.framework, account → key; ACL binds to the stable notarized signature), redacted from the settings blob returned to the webview. A sibling `0600` `secrets.json` is the fallback: older file-stored keys auto-migrate into the Keychain on first read, a Keychain failure falls back to the file so a key is never lost, and `FROGLIPS_SECRETS_FILE=1` forces the file. If neither can be written (or, for local server variables, the stored copy cannot be read when new values are saved), a custom-backend key, saved API key or variable value stays in this file (it is `0600`) so it is never lost; either way the webview receives only a marker. Load on startup, save on change. (Keys briefly used the file because *ad-hoc* re-signed builds reset the Keychain ACL and re-prompted; a stable notarized Developer ID signature removes that, so the Keychain is the default again.)

### `mcp/mod.rs` (native remote transport)

The MCP client abstracts over a `Transport` enum with two arms behind one `ServerHandle` + RPC path:

- **`Stdio`** — line-delimited JSON-RPC over a spawned child (env stripped to a safe allowlist, dynamic-linker keys rejected; saved variable values resolved natively from the Keychain (or its file fallback) for the same command, arguments and variables only, every stored variable given back as the marker).

`mcp/trust.rs` records, per server and in the secret store (account `mcp_trust:<name>`, not settings.json), the launch allowed through the native confirmation dialog (`LocalLaunch::identity`: a hash of command, args and every variable with its value after the Keychain values are filled in, or the remote URL) and the hash of the tool list accepted for it. `start_server` / `start_remote_server` refuse a launch with no such record, so the launch-time autostart only starts recorded ones. A tool list whose hash differs from the accepted one marks the server `changed`: `list_tools` and `call_tool` refuse it until `mcp_accept_tools` accepts the list shown by `mcp_review_tools`.
- **`Remote`** — the MCP **streamable-HTTP** transport: one HTTP POST of the JSON-RPC envelope per request; the reply is a single JSON object or an SSE stream (`parse_sse_for_id` correlates by request id, accepts string ids). The server's `Mcp-Session-Id` is captured on `initialize` and echoed afterward; an optional bearer token (Keychain, or the `secrets.json` fallback; never logged) authenticates; teardown best-effort `DELETE`s the session. Bodies are read chunk-bounded against `MAX_RESULT_BYTES`.

Remote endpoints are **SSRF-guarded and DNS-pinned** on the shared route in `net.rs`: `validate_remote_url` does a cheap scheme + literal-IP + metadata-hostname check, then `build_client_pinned` takes `net::route_to` (or `net::route_over` with the addresses discovery already checked) and `net::pinned_client_builder`. A name looked up on this Mac (no proxy, or a `socks5://` proxy) has every address checked against blocked space (link-local incl. `169.254.169.254`, unspecified, multicast, Alibaba's `100.100.100.200`) and the client pinned to exactly those addresses, closing the rebind TOCTOU; a `socks5h://` or `http://` proxy is given the name and nothing is looked up here. Without a proxy, loopback and LAN servers the user typed stay allowed; under a proxy only public addresses are reached and a LAN server is refused, never reached directly. Both transports share `finish_start` (initialize → `notifications/initialized` → `tools/list`, 256-tool cap, prompt-injection sanitization of tool names/descriptions/schema strings) and register in the global `REGISTRY`.

## Frontend modules

### `ChatWindow.tsx` + `src/hooks/` + extracted components

`ChatWindow.tsx` joins the pieces of the chat: it holds what several of them share (the open chat, the error bar, whether a reply or run is going on) and lays out the page. Its pieces are in `src/components/chat-window/`, one per concern or region:

- `useOpenConversation` (the messages, and creating the chat with its first message), `useConversationParams`, `useInterruptedRun` + `ResumeBanner`, `useAgentMode`, `useAgentWorkspace` (folder and project policy), `useAutoRoute`, `useCompareMode`, `useReadyToSend` (starts the model for a message) and `useUpdateNote`.
- `StreamingMessageList` holds the text of the reply being written, so that the window is drawn again only when a reply starts and ends, not for every token.
- `RecallPill`, `UnsavedCodeBar`, `RoutingBar`, `RestartNotice`, `SteeringRow` and `QuickReplyToast` around the message box; `CloudSendDialog` and `EditMessageDialog` over it.
- `click-parts.ts`: the panels only a click opens (agent settings, params, routes, tool history, opening a cited file). They are in chunks of their own, fetched right after the chat is drawn (`lib/lazy-part.tsx`), so a click still opens them at once.

The message box, `ChatInput.tsx`, has its pieces in `src/components/chat-input/`: `useAttachments`, `usePromptMenu`, `useDictation` and `useVisionSupport`.

Other parts are shared or stand on their own:

- The **send pipeline** is in a `useChatSend` hook — the whole "persist user message → recall memory → stream or run agent → persist assistant message → extract facts" flow. A `useEvent` hook replaces the old render-time ref-mutation pattern.
- Confirmation modals share one `ConfirmDialog`.
- The agent toolbar, agent settings panel, and export menu are extracted as `AgentToolbar`, `AgentSettingsPanel`, and `ExportMenu` components.
- `EmptyChatLanding` replaces the blank chat surface with clickable example prompts.
- `ParamsPanel` edits per-conversation model parameters; `ContextMeter` shows live context usage by the composer.

Incidental concerns remain in focused hooks under `src/hooks/` (and one host component):

- `useChatSend` — the send pipeline (above). Its steps are in `src/hooks/use-chat-send/`: save the user turn, gather memories, route and excerpts, choose the model, build the outgoing messages, then a plain reply or an agent run and the saving of its answer.
- `useAgentSettings` — agent preset, allowlist, approval flags, commands approved for the session.
- `useCitationOpener` — workspace-confined citation-chip file opens; asks the backend for the real file first and confirms it once per file.
- `useApprovalQueue` — tool approvals, one at a time, answered by id (`ToolApprovalDialog`).
- `AskUserHost` (component, `src/components/AskUserHost.tsx`) — questions from agent runs in this window (`lib/agent-loop/ask-user.ts`).
- `useQuickPromptToast` — quick-prompt completion toast.
- `usePlatformChrome` / `useWindowGeometry` — window chrome and geometry.
- `useTauriEvent` — shared Tauri event-listener boilerplate, adopted across components that previously hand-rolled it.

`ChatWindow` holds `convRef` and passes it to `useChatSend`, which keeps the other race-safety primitives (one `CurrentSend` per message, with `isShown()` and its own `AbortController`; `useInFlightSend` holds the one that is running) and returns a typed `send()` / `resend()` pair (the latter backing the edit-message feature).

### `lib/conversation-params.ts` / `lib/conversation-tags.ts`

`conversation-params.ts` decodes/encodes the `conversations.params` JSON string into a typed `ConversationParams` (temperature / top-p / max-tokens / system-prompt). Every field is independently nullable; a `null` field or absent params means "use the backend default", and bad or partial JSON degrades to all-null rather than throwing — a corrupt column must never break sending a chat. `conversation-tags.ts` similarly decodes/encodes the `tags` JSON-array string defensively (dedup, trim, case-insensitive).

### `lib/agent-loop/`

The tool-calling loop, split into focused modules:

- `runner.ts` — holds the workspace for a run and goes from turn to turn: ask the model, read its reply, run its tool calls. The steps are in `runner/`, and everything one run remembers is in one object, `AgentRun` (`runner/run.ts`), whose parts each belong to one file:
  - `prepare.ts` — sets up a run: history (and the turns of a resumed run), prompt, skills, MCP tools, limits. `finish.ts` cleans up after it, however it ended.
  - `access.ts` — what the run may call and where it may send data; `skill-context.ts` — imported skills placed in the prompt.
  - `ask-model.ts` — one request: the conversation cut to the context window, sent, and the reply read as it streams.
  - `read-reply.ts` — what a reply means: tool calls, the final answer, or a reply to ask for again (empty, unreadable, announced but not done). `steering.ts` — messages the user sends meanwhile.
  - `test-check.ts` — before a chat ends after changing files, a `run_shell` call for the project's tests, made for the model and passed through the same gates; `test-command.ts` picks the command from a fixed set.
  - `tool-turn.ts` — the calls of one reply, in order. `prefetch.ts` runs a turn of only reads at the same time.
  - `tool-gates.ts` — every check between a tool call and the tool, top to bottom in `passGates`: permission, arguments, repeated reads, project policy, Full access and approvals given ahead, sites, the look-up of what the call acts on, and the person. Only a call that passed them all can be handed to `run-tool.ts`, which runs it and takes in its result. `run-approvals.ts` — what the person answered during the run.
  - `progress.ts` — repeated turns, failures in a row and endless research; tells the model to stop and report, then ends the run. `read-memory.ts` — results of reads still at hand, and reads repeated too often.
  - `transcript.ts` — the messages, and the one place a tool result and its audit row are written. `checkpoints.ts` — saves the turns so an interrupted run can be resumed. `helpers.ts` — subagents and what they inherit. `abort.ts` — ends a wait when the run is stopped.
- `agent-chat.ts` — the backend-aware chat primitive: dispatches the LLM call to Ollama (NDJSON `/api/chat`), MLX (OpenAI-compatible `/v1/chat/completions` with `tools`), Native (in-process `mistralrs` tool-calling), or a custom / OpenRouter backend (through the Rust custom-backend client). The agent runner supports all of them; in chat, agent mode is off while a Native model is loaded. They share one resolved per-backend chat config so behaviour is consistent.
- `context-manager.ts` — budgets the message array against the model's context size before each call: oversized tool results are truncated in the sent copy and the oldest turns collapse into a synthetic summary, while the system prompt is always kept.
- `dispatch.ts` — tool dispatch, plus the split-out `url-safety.ts`, `dry-run.ts`, and `diff.ts` modules.
- `ollama-client.ts` / `stream-types.ts` — Ollama client and shared streaming types.
- `subagent.ts`, `system-prompt.ts`, `tools.ts`, `mcp-tools.ts`, `types.ts`, `tool-call-merge.ts`.

Per iteration:

1. Send `messages + tool defs` to the active backend through `agent-chat.ts`, streamed (for Ollama, `/api/chat` with `stream: true`)
2. Read the token counts (normalized to `prompt_eval_count` + `eval_count` for every backend) → accumulate token metrics
3. If response has `tool_calls`:
   - Dedupe: if this turn's calls are the same as one of the last 3 turns, inject `duplicate_call` hint and continue
   - For each call: parse args, permission check (`permissions.ts`: allowlist, tools/MCP servers switched off, Computer Use), dangerous-tool confirmation (or session approve-all / remembered routine command, `approvals.ts`), and, once the run holds local or untrusted content, a confirmation for requests to sites the user did not name — refused when nobody can answer; Flow cards follow their own site setting (`egress.ts`)
   - Execute via `executeTool`, which applies the permission check and request rule again, then calls the Tauri command
   - Append the result as a `role: "tool"` message
4. If no `tool_calls`: that's the final answer — return.

Retries 5xx and network errors twice with 500/1000 ms backoff, on every backend. Aborts cleanly on `signal.aborted`.

### `lib/agent-presets.ts`

`AgentPreset` shape with `allowedTools` + `systemPromptOverride`. Eight built-ins (general, coder, researcher, shell, critic, editor, skeptic, summarizer) + room for user-defined ones (`agent.presets.custom` in localStorage). Active preset id in `agent.activePresetId`.

### `lib/memory-client.ts`

Embeddings via Ollama (`/api/embeddings`; the model is a setting, `nomic-embed-text` by default). 256-entry LRU cache keyed by `model:trimmedContent`. Availability TTL 60 s when up, 5 s when down. `formatRecallBlock` strips hidden characters, escapes `&`, `<` and `>`, and wraps the memories in a `<recalled_memories>` block followed by a note that it is reference data, so a memory's text can't close the block.

### `lib/mlx-client.ts`

`streamChat()` async generator over the OpenAI-compatible `/v1/chat/completions` endpoint with `stream: true` (MLX in plain chat, and Ollama Cloud models through Ollama's `/v1` endpoint). For MLX the base URL and bearer token come from `mlx_endpoint` on every request. Handles abort signal. A request is aborted after 5 minutes without response headers or 2 minutes without new data, so a hung server can't wedge the UI.

### `lib/native-client.ts`

`streamNativeChat()` async generator that subscribes to `native-chunk:<op_id>` Tauri events for each token delta, drains via an internal queue, and yields `{delta, done}` chunks. Drop-in replacement for `streamChat()` — the callers (`useChatSend`, `useCompare`, auto-continue) pick it when the backend is `native`. Listeners cleaned up in `finally`.

### `lib/markdown.ts`

`renderMarkdown(md)` pipes assistant content through `marked` (GFM enabled) and `highlight.js` (grammars loaded on demand) for syntax highlighting, then through DOMPurify with a strict tag + attribute allowlist. A custom `afterSanitizeAttributes` hook replaces any anchor `href` that is not `http(s)`, `mailto` or a `#` fragment with `#`, forces `target="_blank" rel="noopener noreferrer"` on anchors, and removes images whose source is not an inline `data:image/*`. User messages go through `renderUserContent`, which escapes prose and renders code fences through the same path. The HTML that `MessageList` sets with `dangerouslySetInnerHTML` comes from these two functions.

### `components/MessageList.tsx`

Renders the chat transcript, from pieces in `src/components/message-list/`. The list itself owns the scroll container, following the newest text (`useStickToBottom`), Find (`useFind`) and the buttons on code blocks (`hooks/useCodeBlockButtons`, shared with the Roundtable), and is drawn again for every step of a reply. The persisted-row list and pin state live in a memoized `<MessageHistory>` so streaming-text re-renders (~60 Hz during a reply) don't walk + diff every row each frame — only the live `<StreamingMessage>` re-renders. `.message-list` declares `contain: layout paint` + `overscroll-behavior: contain`; the scroll listener is registered passively with a rAF-coalesced stick check; autoscroll-to-bottom is throttled to every third rAF tick while streaming. Result: scroll stays responsive against long histories during streaming.

`MessageList` also caps initially-rendered rows at the most recent `WINDOW_SIZE = 150` and gates the rest behind an explicit "Show earlier messages" control (the newest messages — the ones that stream and that autoscroll targets — are always fully rendered).

### `components/McpView.tsx`

MCP server surface, opened from **Browse / add servers** in the Skills & Tools view — two tabs. **Installed**: the configured server set (settings.json is authoritative; `localStorage` keeps only a name/transport/enabled index for first paint), each with a live status dot, stdio/remote badge, tool chips, and start/stop/remove; start dispatches to `mcp_start_server` (stdio) or `mcp_start_remote_server` (remote). **Browse**: searches the official MCP registry via `mcp_registry_search` (the registry filters and pages), rendering `McpRegistryEntry` cards; **Add** opens the server form prefilled — a stdio launch (`npx -y <pkg>` / `uvx <pkg>`) for a package entry, the URL for a remote endpoint — and starts nothing itself.

### `App.tsx` and `app/`

`App.tsx` owns what the parts of the main window share (model status, open chat, page shown) and places them; each part is a file in `src/app/`: the start-up work and first-run gate (`useStartup`), backend events (`useBackendEvents`), keyboard shortcuts (`useShortcuts`), the menu (`AppMenu`), the windows opened from it (`AppWindows`), the chat list with its row menu (`ConversationList`), the header, and the notices.

`ViewId` is `"chat" | "workflows" | "knowledge" | "mcp" | "roundtable" | "messaging"`. The view switcher (`ViewNav`, driven by `NAV_ITEMS`) is a stacked, full-width sidebar button list. Every page besides the chat is lazy-loaded by `KeptPages` the first time it is opened, wrapped in its own `ErrorBoundary`, and stays mounted from then on; while hidden its effects are off. `App` wraps its tree in `WorkflowRunProvider` and `RoundtableRunProvider`, so a run's state survives view navigation. `App` itself must not read those providers: it would be drawn again on every streamed word.

### `components/AboutYouModal.tsx` + `lib/user-profile.ts`

Structured user profile stored on this Mac (name / occupation / location / about / response-style + an enabled toggle). `formatUserProfile` renders the enabled profile as a system-prompt block (framed as context the model has, not something to repeat back), which `useChatSend` prepends to chats with a model on this Mac, and to chats with a cloud model or a model on another machine only when it is switched on in **Privacy & safety → Sharing with cloud models** (off by default). The workflow runner **intentionally does NOT inject** the profile — workflow agents are task-focused and some models (kimi-k2.6:cloud in particular) were observed picking the profile's name as a literal filename when the card prompt mentioned a file destination. Stored under `settings.user_profile`. Saving with any field filled auto-enables the profile (foot-gun fix — the original required two clicks).

### `lib/auto-continue.ts` + `components/ContextRolloverBanner.tsx`

When estimated context use crosses ~85% of the active model's window (resolved via `lib/model-context-lookup.ts`: the Rust `model_metadata` command — Ollama `/api/show`, or `config.json` for MLX and Native — then a direct Ollama `/api/show`, then a name heuristic; cached per `(backend, model)`), a banner appears above the composer. It shows only while an Ollama, MLX or Native backend is running with a model. For a model that is not a cloud model and whose window size is known, once the conversation grows while open, it counts down 5 s once, then summarizes prior turns via the active backend and forks the conversation into a fresh "Continued: …" chat seeded with the summary, stored once as a fenced reference-data message; for a cloud model the user starts it.

### `components/ToolHistory.tsx`

Slide-out panel listing every tool call in the current conversation. Walks message history, pairs `assistant.tool_calls` entries with their matching `role: "tool"` results by `tool_call_id`, and displays each with an ok/err status badge + collapsible args + JSON result.

### `lib/tauri-api.ts`

Typed `invoke()` wrapper. Single object `api` with the backend commands as methods (the quick-prompt window and one diagnostics write call `invoke` directly).

## Data flows

### Sending a message (MLX mode)

```
ChatInput.onSend
  → useChatSend send()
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
  → useChatSend send()
    → api.addMessage(user)
    → recall() → formatRecallBlock()
    → runAgentLoop({...})
       LOOP:
       → agent-chat call with tools (active backend)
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
    → tauri command spawns `ollama pull` or `hf download` (`huggingface-cli download` as fallback)
       (1800 s timeout, kill_on_drop)
  → onPulled() — the parent updates (ModelPicker reloads its model list)
  → refreshInstalled() — re-fetches the installed list
```

## Security boundaries

| Threat | Mitigation |
|---|---|
| Path traversal (`../../etc/passwd`) | `resolve_path` rejects `..` explicitly + canonicalizes via `fs::canonicalize` |
| Symlink escape (`/tmp/link → /etc/passwd`) | Canonical path checked against protected list and workspace root, then opened with `O_NOFOLLOW_ANY` (`agent/safe_io.rs`) so a link swapped in later is refused |
| Repository-named programs (hooks, filters, diff/textconv, signing, fsmonitor) | Git tools override them by config, refuse discovered bare repos, and run git under a Seatbelt profile allowing no other program; `.git` contents write-blocked for file tools |
| Reading credentials | `is_protected_for_read` blocks `.env*`, `credentials*`, key and token file names, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.tauri`, Keychains, Cookies, token stores, password managers, histories, browser profiles, sudoers, TCC; names are folded the way macOS compares them |
| Writing to system paths | `is_protected_for_write` adds `/System`, `/etc`, `/private/etc`, and the manifest's `runsLater` inventory of what programs outside the sandbox later run or load: LaunchAgents/Daemons and other login items, cron/`at` tables, shell/editor/tool startup files (and compiled `.zwc` files anywhere), what startup files and git config name (`PATH`/`fpath` folders, sourced files, includes, hooks), toolchains and version managers, program folders in home, the Homebrew, `/usr/local` and MacPorts prefixes (but `var`), `/Applications`, `~/Applications`, model stores; the file tools' move and delete refuse a folder that holds a protected entry |
| Destructive shell | `classify_shell_risk`, a heuristic, flags patterns such as `rm -rf /`, `mkfs`, `dd of=/dev/`, the `:(){:|:&};:` fork bomb and `curl … | sh` (and marks `sudo` as privileged); a flagged destructive call needs an extra acknowledgment in the approval dialog, is never covered by an advance approval, and is refused in auto-approved Flow cards. It is not a security boundary |
| Prompt injection through recalled memories | `formatRecallBlock` strips hidden characters and escapes `&`, `<` and `>`, so a memory's text can't close the `<recalled_memories>` block |
| Tampered update binary | Minisign signature verified against embedded public key before install |
| Memory writes containing secrets | Extracted facts that match `SECRET_PATTERNS` (AWS/OpenAI/GitHub/Slack/JWT/labeled hex/bearer and others) or the shared credential shapes in the security manifest are dropped before saving |
| External URL opening (`open_external`) | Any `http(s)` URL with a valid host (the old host allowlist was removed so registry/model links resolve); non-http schemes rejected |
| MCP remote SSRF / DNS-rebinding | `validate_remote_url` + the shared `net::route_to` / `route_over` route: a name looked up here (no proxy or `socks5://`) has its addresses checked (link-local incl. `169.254.169.254`, unspecified, multicast, Alibaba `100.100.100.200`) and the client pinned to them; name-resolving proxies get the name; public-only reach and LAN servers refused under a proxy |
| MCP remote response flooding | Chunk-bounded body read against `MAX_RESULT_BYTES`; 256-tool-per-server cap; tool name/description/schema sanitized for prompt injection |
| Cloud API keys (custom backends, MCP remotes), MCP server variables | macOS Keychain by default (account → key, e.g. `mcp:<name>`, `mcp_env:<name>`; ACL bound to the notarized signature), `0600` `secrets.json` fallback w/ auto-migration (a custom-backend key or server variable that cannot be stored there stays in the `0600` settings.json); read server-side per request, redacted from the settings the webview receives + logs |
| Approved-but-malicious `run_shell`/`run_code` | Default-on Seatbelt (`sandbox-exec`) profile from the manifest that limits writes by who let the command run (a person's own approval: everywhere but the protected places and app settings in home; Full access: everywhere but the protected places; nobody asked: only the workspace, temporary folders, listed tool caches and folders the user added), and denies read/write/connect in credential rows, writes to startup files, Python startup-code entries and system paths, replacing a link that leads to one, renaming their parent folders, the SSH agent, `open`/AppleScript/cron/`at`, mounting, settings changes, the pasteboard and inspecting or signalling processes outside the sandbox; each child is its own responsible process, so the app's macOS permissions are not lent to it; env-scrub; every process a command started is stopped when it ends, times out or is cancelled (a fork bomb that outruns the 3 s search is not); `RLIMIT_FSIZE`/no-core. Without a working sandbox the shell, code and AppleScript tools don't run. It reduces the risk; the per-call approval stays the main boundary |
| Subprocess leaks | Agent shell and code commands have timeouts, and every process they started is stopped when they end, time out or are cancelled, and when the app quits; many other children use `kill_on_drop(true)`; the Ollama service is left running after the app quits on purpose |

## Configuration

| Setting | Where | Default |
|---|---|---|
| Workspace root | `~/Library/Application Support/Froglips/settings.json` | None |
| Per-conversation model params | `conversations.params` column (SQLite, JSON) | None (backend default) |
| Conversation pin / tags | `conversations.pinned` / `conversations.tags` columns | Unpinned / no tags |
| Agent allowlist (used when the active preset names no tools) | `localStorage["agent.allowlist"]` | Empty (all tools) |
| Active preset | `localStorage["agent.activePresetId"]` | `general` |
| Custom presets | `localStorage["agent.presets.custom"]` | None |
| Memory mode | `localStorage["froglips.memoryMode"]` | `manual` (shown as Suggest) |
| Crash log | `~/.local-llm-app/crash.log` | (created on first panic) |
| App log | `~/.local-llm-app/app.<date>.log` (daily, 5 kept) | (created at startup) |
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
