# Froglips

![Froglips](assets/banner.png)

![Froglips — home: pick a model, then a lane (Agent / Flows / Table / Knowledge)](assets/screenshot-home.png)

**Froglips — the local-LLM power workstation.** A native macOS app that turns a model on your own machine (or a cloud model you choose) into a real working environment.

**The moat:** a visual multi-agent **Workflows** canvas that can run on **in-process native inference**. You place agent cards on a table-top, chain them output→input, and run a multi-agent pipeline. On the Native backend, the models powering those cards run *inside the app process* on an embedded `mistralrs` + candle + Metal engine, with **zero install**: no daemon, no Python, no subprocess. A card can also use an Ollama or MLX model, including an Ollama Cloud model that runs off this Mac.

Plain chat is the substrate; the product is built on four pillars:

- **Workflows** — an agent-orchestration canvas: place agent cards on a table-top, wire them into a chain, hand output→input between them, and run (or schedule) multi-agent pipelines on the model you have loaded or a model you pick for each card.
- **Agent** — a tool-calling loop with filesystem/shell/web/code/task tools, MCP servers, an optional workspace root for the file tools, a shell sandbox, dry-run mode, and risk-classified confirmation.
- **Knowledge** — vector-recall memory, project RAG, and a searchable, taggable conversation history.
- **Models** — manage a fleet of local models, with per-conversation parameters and a live context-usage meter.

Froglips ships its own **native backend** — an in-process engine (`mistralrs` + candle + Metal) that runs models directly on Apple Silicon with zero install — alongside agent mode, agent-orchestration workflows, vector-recall memory, and signed auto-updates.

![version](https://img.shields.io/badge/version-0.14.46-22c55e) ![platform](https://img.shields.io/badge/platform-macOS%20Apple%20Silicon-blue) ![stack](https://img.shields.io/badge/stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Rust-orange)

## What it does

- Native desktop app (Tauri 2 + React 19 + Rust) — no Electron, ~57 MB binary
- **Built-in native backend**: an in-process engine (`mistralrs` + candle + Metal) that runs models directly on your hardware — no subprocess, no daemon, zero install
- Conversation history in SQLite (`~/.local-llm-app/db.sqlite`) with WAL + connection pooling, a numbered `user_version` migration ladder, and DB-corruption recovery (integrity-check + quarantine on startup)
- **Markdown rendering** w/ syntax highlighting via `marked` + `highlight.js` (18 languages). DOMPurify-sanitized.
- **Light + dark + System themes**, ☀/☾ toggle in the top bar, persisted; **System** follows the OS appearance and live-updates; reduced-motion support
- **Conversation organization**: pin, tag, and message-content search (not just titles); pinned conversations sort first; auto-titling from the first message; **Markdown export** per conversation; undo toast for conversation delete
- **Memory system**: vector recall (`nomic-embed-text` by default), automatic fact extraction, dedup at 0.85 cosine by default, Unicode injection sanitization
- **Agent mode**: tool-calling loop — filesystem (`read_file`/`list_dir`/`search_files` literal+regex/`file_exists`/`edit_file`/`multi_edit`/`write_file`), shell (`run_shell` + `applescript_run`), git (`status`/`diff`/`log`/`show`/`branches`/`commit`), web (`web_fetch` + `web_search` + `http_request`, all SSRF-guarded; a web app on this Mac opens only when you allow that call), a headless browser (`browser_*`, uses the Chrome on your Mac), code intel (`find_definition`/`find_references`/`format_code`), macOS (`screenshot`/`clipboard_get`+`set`/`open_app`/`open_result`/`show_notification`), docs (`read_pdf`), background tasks (`task_create`/`status`/`list`/`cancel`), and recursive `spawn_subagent` + `ask_user` for human-in-the-loop. File tools confined to an optional workspace root, structured errors, untrusted-content injection scanning, an agent-loop context-window manager (budgets messages so small-context models are less likely to overflow; the budget is an estimate), a consecutive-error budget, per-call confirmation w/ destructive-pattern badges, and risk-classified MCP tools that require confirmation in chat.
- **Roundtable**: multi-model conversations — several models (local or cloud) take turns round-robin on a shared transcript, and you can step in as moderator mid-run. A run stops at a round limit, at an estimated $ budget or when you stop it, each turn has a time limit, each seat sees the whole transcript or only the most recent turns, and a failed turn is skipped instead of ending the run. The run state is lifted to App level so it survives view navigation; completed runs are saved as reusable **outcomes** (reopen, re-run, or export to file). *(In the app's sidebar this surface is labeled **Table**.)*
- **Multi-model router**: an **Auto-route** chat toggle that picks the best-fit configured model per message — keyword fast-path → semantic match (cosine over per-route example *utterances*, embedded locally) → a classifier prompt to the active model → the route you marked as default. Routes bind a model/backend/role; each answer is attributed to the model that produced it. Save named, note-able **configurations** (e.g. "Hybrid cloud+local", "All-local private") and switch the whole set in one click; a **Test routing** box shows which route a message takes without sending a chat. See the [User Guide](docs/USER_GUIDE.md) §5b.
- **Agent presets**: General / Coder / Researcher / Shell / Critic / Editor / Skeptic / Summarizer — selectable per turn
- **Workflows**: an agent-orchestration canvas — a corner card deck and a table-top where you create agent cards, wire them into a left→right chain, hand each card's output to the next as input, run the whole pipeline or a single card, and schedule unattended runs. Each card carries its own model, role/preset, **optional custom system prompt** (overrides the preset's role for that card only), prompt, tool allowlist, and schedule. The **Run workflow / Stop** button lives in the global top-bar next to the theme toggle; per-card status renders in the right-hand status panel. Approval is a single per-card **Auto-approve this agent's tool calls.** checkbox — when ticked the card auto-approves its own allowlisted tool calls (on both manual and scheduled runs), but only in the folder it was approved for, and it still refuses calls the risk check marks destructive or piped from the network (MCP tools aside); when not, a run you start asks you once, before it begins, to allow the tools that need approval for that run, and scheduled runs refuse them. Either way, the `remember`, `clipboard_set`, `open_result`, `workflow_save_skill`, `workflow_delete_skill` and `create_flow` tools ask you on every call in runs you start and are not offered to scheduled runs. A card with auto-approve or a schedule saved by an older version needs one manual run (or **Approve for this folder**) before it runs on its own, and an auto-approved card that runs shell commands or MCP tools runs only once you tick **Let it send requests to any site** for it. There is no separate session-level toggle. Irreversible tools (`delete_path`, `kill_process`, `agent_undo`) are not selectable in the card tool picker and never auto-run. To disconnect an edge, click it, then click it again within 3 seconds. A **Run History** panel records past runs of each workflow — manual or scheduled — with when they ran, status, and per-card output. *(In the app's sidebar this surface is labeled **Flows**.)*
- **MCP servers (Skills & Tools)**: a management hub to search the official MCP registry (`registry.modelcontextprotocol.io`), install **stdio** servers (`npx`/`uvx`) or add **remote** streamable-HTTP endpoints (bearer token in the macOS Keychain — `0600`-file fallback — SSRF-guarded + DNS-pinned), and view/start/stop/remove them. Before a server first starts or connects, Froglips asks in a native macOS dialog that shows its program, arguments and variables (or its address); allow only servers you trust. Variable values are kept in the macOS Keychain when it can be used. A local server starts only from a copy of its program in a place the shell sandbox write-protects or your account cannot write, such as Homebrew, the system folders or `~/.local/bin`, which reduces the risk that a command the agent ran changed it; a copy in a folder the agent's commands may write is refused. Connected servers' tools become available to the agent (confirmation-gated in chat; in Flows they run only on a card with auto-approve and **Let it send requests to any site** ticked, or when you allow them before a run you start).
- **About You**: a local user profile (name, occupation, location, anything else the model should know, response style) injected into chats so the model knows who it is talking to — stored on-device, never auto-populated. With a cloud model, or one Froglips cannot confirm runs on this Mac, it is sent only if you switch it on in **Privacy & safety → Sharing with cloud models** (off by default). (Workflows intentionally skip the profile injection — agents there are task-focused and some models were observed picking the profile's name as a literal filename.)
- **Per-conversation model parameters**: temperature / top-p / max-tokens / system-prompt overrides, with a live context-usage meter by the composer
- **Auto-continue**: on the Ollama, MLX and Native backends, when a conversation crosses ~85% of the active model's context window, a banner above the composer summarizes the prior turns via the same backend and forks the chat into a fresh "Continued: …" conversation seeded with that summary — the original thread stays intact
- **Reasoning disclosure**: for thinking models (R1 / Qwen3 / gpt-oss …) the `<think>` chain-of-thought streams into a collapsible "Thinking…" disclosure that collapses to "Thought for a moment" once the answer arrives — kept out of the final prose
- **In-conversation find** (Cmd+F): a find bar scoped to the open conversation marks and steps through hits across the whole thread (including collapsed/earlier rows), with next/prev and a live match count
- **Project RAG corpora**: index a local folder so the agent can semantically search it; corpora carry a manifest (chunk count, last-indexed age), a **Stale** badge when source files change, one-click re-index, and clickable search hits that open the source file
- **Model capability badges**: the picker flags vision-capable models and a tool-calling fitness hint (good / weak / untested) plus a compact context-window marker, so you pick a model that will succeed before hitting a wall
- **Tool-history slide-out panel** for debugging agent runs (**History** button in the agent toolbar)
- **Data backup**: online SQLite backup, versioned JSON export (conversations + messages + memory), and additive import
- **Diagnostics**: local crash logging (`~/.local-llm-app/crash.log`), a daily-rolling app log (`~/.local-llm-app/app.<date>.log`), a crash-log viewer, and an export-diagnostics-bundle command — all on-disk, no telemetry
- **Model library**: live Hugging Face and Ollama search with the sites' own filters, every version of a model, inline pull/stop/delete, dedicated *Installed* tab w/ sizes + total disk usage
- **Remove refusals**: make a copy of a Hugging Face model that no longer turns requests down (abliteration), on your Mac, with a test before and after
- **Auto-updater**: minisign-signed updates from GitHub Releases. A background check is on by default (Settings toggle to turn it off) and never installs on its own; **Update & restart** on its notice, or **Check for updates** in Settings, downloads and installs a newer version (installing stops running agent commands and the app's model servers until it has restarted)
- **Keyboard shortcuts**: Cmd+N (new chat), Cmd+L (model library), Cmd+K (command palette), Cmd+F (find in conversation), Cmd+, (settings) — press **?** anywhere outside a text field for the shortcuts cheatsheet
- macOS-native bits: tray icon, file drag-drop, voice input

## Quick start

**Homebrew:**

```sh
brew install --cask jeritano/tap/froglips
```

**Or manually:**

1. Go to the [latest release](https://github.com/Jeritano/FrogLips/releases/latest)
2. Download `Froglips_X.Y.Z_aarch64.dmg`
3. Open the DMG, drag `Froglips.app` into `/Applications`, eject the DMG
4. Double-click to open — releases are signed with a Developer ID certificate and
   notarized by Apple, so macOS only asks once to confirm opening an app
   downloaded from the internet; no right-click or quarantine workaround is needed
5. The setup wizard walks you through picking a starter model (you can run it
   again from ☰ → **Re-run setup wizard**); later, use the model dropdown →
   **⬇ Browse & download models…** to add more

That's it. No daemon, no Python — Froglips's native backend runs the model in-process via embedded Metal kernels. The first model load pulls weights from HuggingFace into `~/.cache/huggingface/hub`; later loads read them from disk without downloading again. With an **Outbound proxy** set in **Privacy & safety**, that download needs Hugging Face's `hf` command-line tool.

See [User Guide](docs/USER_GUIDE.md) for full walkthrough.

## Requirements

### Runtime (end user)
- Apple Silicon Mac (M1+)
- macOS 13 (Ventura) or later
- **Zero install.** Froglips's native backend loads models directly via embedded mistralrs + Metal kernels. HuggingFace model weights download on demand into `~/.cache/huggingface/hub` (with an **Outbound proxy** set in **Privacy & safety**, that download needs Hugging Face's `hf` command-line tool).

### Build (developer)
- Full **Xcode** (from App Store, not just Command Line Tools — `mistralrs` needs the `metal` compiler)
- `sudo xcodebuild -runFirstLaunch && xcodebuild -downloadComponent MetalToolchain`
- Node 20.19+ (CI uses Node 22) and Rust through rustup (`rust-toolchain.toml` pins 1.96.0)
- `cargo-audit` for `npm run release` (`cargo install cargo-audit --locked`)

## Development

```bash
npm install
npm run tauri dev   # HMR for frontend, Tauri restart for Rust
```

Dev builds leave out native inference (the `native-mistralrs` Cargo feature is off by default), which keeps iteration fast. To include it:

```bash
npm run tauri dev -- --features native-mistralrs
```

`FROGLIPS_SKIP_NATIVE=1` only affects `npm run release`, where it leaves the engine out.

## Build a release

```bash
npm run release     # kills running app, builds, signs, installs to /Applications
```

Then publish the GitHub Release with the six assets listed in [Release Process](docs/RELEASE_PROCESS.md): the updater archive and its `.sig`, the DMG, `latest.json`, `SHA256SUMS` and `SHA256SUMS.minisig`.

## Documentation

- [User Guide](docs/USER_GUIDE.md) — getting started, every feature explained
- [Architecture](docs/ARCHITECTURE.md) — how the pieces fit together
- [Agent Layer](docs/AGENT_LAYER.md) — tools, security, sandboxing, presets
- [Release Process](docs/RELEASE_PROCESS.md) — versioning, signing, publishing
- [Architecture Decision Records](docs/adr/) — permanent record of architectural choices (Tauri 2 stack, macOS-only first, local-first with no telemetry, MCP as the extension mechanism, etc.)

## Contributing

- Read [CONTRIBUTING.md](CONTRIBUTING.md) and the relevant ADR(s) before opening a PR.
- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `chore:`, `docs:`).
- Security issues: do NOT file in the public tracker. Report them privately as described in [SECURITY.md](SECURITY.md).

## Data locations

| What | Where |
|---|---|
| App settings (workspace root) | `~/Library/Application Support/Froglips/settings.json` |
| Conversation + memory DB | `~/.local-llm-app/db.sqlite` |
| Hugging Face model weights (Native, MLX) | `~/.cache/huggingface/hub/` |
| Updater private key (DO NOT COMMIT) | `~/.tauri/froglips.key` |

## License

MIT License — Copyright (c) 2026 Joseph D Eritano.

Open source. You may use, modify, and distribute Froglips freely; the only
condition is that the copyright notice and license text are kept in copies.
See [LICENSE](LICENSE) for the full terms. Bundled third-party dependencies
remain under their own respective licenses.
