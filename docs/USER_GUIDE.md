# Froglips — User Guide

Version 0.14.45 · macOS (Apple Silicon)

## 1. Install

### From Homebrew

```bash
brew install --cask Jeritano/tap/froglips
```

### From a release

1. Download the latest `Froglips_*_aarch64.dmg` from the [Releases page](https://github.com/Jeritano/FrogLips/releases/latest).
2. Open the DMG and drag `Froglips.app` to `/Applications`.
3. Double-click to launch. The app is signed with a Developer ID, notarized, and stapled, so it opens without any Gatekeeper right-click or quarantine workaround.

### From source

```bash
git clone https://github.com/Jeritano/FrogLips.git
cd FrogLips
npm install
npm run release
```

This kills any running Froglips, builds, signs, installs to `/Applications` and puts a Froglips link on your Desktop — notarized when Developer ID + notary credentials are configured, ad-hoc-signed otherwise. It needs full Xcode, Node, Rust and `cargo-audit` (see [Build prerequisites](RELEASE_PROCESS.md#build-prerequisites)), and it stops on a tree with uncommitted changes; for a local-only install of changed code, run `FROGLIPS_LOCAL_BUILD=1 npm run release`.

## 2. Prerequisites

**Install nothing.** Froglips ships its own native backend — an in-process engine (`mistralrs` + candle + Metal kernels) that runs models directly on your hardware. There is no daemon to install, no Python to set up.

On first launch the setup wizard offers a starter model for this backend (`Qwen/Qwen2.5-1.5B-Instruct` — small, instruction-tuned, no HF login required) and downloads it in the app; you can run the wizard again from ☰ → **Re-run setup wizard**. The native engine loads **standard** HuggingFace transformers checkpoints (safetensors + `config.json`); MLX-format repos (e.g. `mlx-community/*-4bit`) are not loadable by this backend — use the MLX backend for those. The first load downloads weights from HuggingFace into `~/.cache/huggingface/hub` and warms the model — give it a minute; later loads use the files already on disk and skip the download.

## 3. First chat

1. Pick a starter model in the setup wizard (☰ → **Re-run setup wizard** opens it again). To add other models, use the model dropdown → **⬇ Browse & download models…** (see §4).
2. Click **+ New chat** in the sidebar.
3. If no model is running yet, pick one in the model dropdown and click **Start**. Models under **Built-in engine** run inside Froglips; the ones under **MLX / HuggingFace** need `mlx-lm`, or `mlx-vlm` for the newer types only that one knows (Froglips picks the right one and tells you when it is missing), and the Ollama ones need Ollama.
4. The first load downloads the weights (a few GB for 1–2B-class models) and warms the model — a progress indicator tracks the download and load, and it can take a minute. After that, type and hit Enter; later loads skip the download.

## 4. The Model Library

Open with **Browse & download models…** from the model dropdown. A **Source**
selector at the top switches between views:

| Source | What you'll find |
|---|---|
| **Installed** | Everything currently downloaded, with sizes and a **Remove** button each. Default view. |
| **HuggingFace** | Live `huggingface.co/models` search. Search by name or publisher, sort, and filter by format, size, task, app, version type, license, language, access and inference provider, or by any other Hugging Face tag. The filters and the count come from Hugging Face itself, and **Load more** goes on through the results. MLX models have **Download**. GGUF models have **View files**, which lists every `.gguf` file, those in folders too: **Get in Ollama** has Ollama download that version, for chats and the agent, and **Save file** keeps the file on this Mac for another program (Froglips cannot open it by itself). Files split into parts have no **Get in Ollama** button, because Ollama does not take them. Other models have **Find versions**, which searches for quantized versions of that model. |
| **Catalog** | Curated list of popular Ollama models, Ollama Cloud ones included, with sizes, a fit badge for this Mac's memory, and one-click pull. |
| **Ollama** | Live search of ollama.com, models shared by its users included, with the site's own ability filters, by popularity or newest first. **Pull** gets the default version; **Choose version** lists every version with its size and context window, cloud versions too. Shows a built-in list when ollama.com can't be reached. |
| **OpenRouter** | Cloud models served via OpenRouter — select to activate, no local download. |
| **ModelScope** | Live search of the ModelScope registry. |
| **llmpm** | Locally-served models managed by the `llmpm` process manager. |

**Remove refusals** makes a copy of a Hugging Face model that no longer turns
requests down (this is also called *abliterating* a model). The button is on
installed Hugging Face models, and in the Hugging Face search on text models
that are not GGUF files. Froglips compares how the model reacts to requests
models usually refuse and to ordinary ones, finds the few directions inside
the model that mean "I refuse", and takes them out of the model's weights. Nothing is
sent anywhere, and the original model stays as it is. The window shows
ready-made copies from Hugging Face when there are any, the size to make (full,
8-bit or 4-bit) and why a copy can't be made, for example when the model does
not fit in memory. The work goes on when you close the library; the row at its
top shows the progress and a **Stop** button, and at the end how many of 16 test
requests the model refused before and how many the copy refuses. A model that
thinks is also asked to think first, since it can talk itself into refusing; a
request counts as refused when it is turned down either way. The copy is
listed as `froglips-local/<name>-abliterated` and runs like any other MLX model.
It needs `mlx-lm` or `mlx-vlm`, as MLX models do, and a model type whose parts Froglips knows;
it says so when it does not. The result differs per model, so try the copy
before you rely on it.

A model or file that is downloading has a **Stop** button. A whole-model or
Ollama download may take up to 24 hours; a single file has no overall limit and
fails after two minutes without any data.

### Removing models

- **Installed view:** trash button next to each model. Confirms before deleting (two-click confirm).
- **Inline:** on the HuggingFace, Catalog and Ollama views, any model that's already downloaded shows a red **Remove** button instead of *Pull*.

Removing frees up the actual disk space — there is no undo.

### Model capability badges

To help you pick a model that will succeed *before* you hit a wall, the model
picker annotates models with lightweight badges derived from the model id:

- **Vision** — flags models from known multimodal families (LLaVA, Qwen-VL,
  Gemma 3, Pixtral, Llama 3.2-Vision, …); the image-attach control only shows on
  these.
- **Tool-calling fitness** — a hint of how reliably a model emits the
  OpenAI-style tool calls that Agent mode and Flows need: **good** (e.g.
  Qwen 2.5/3, Mistral, Llama 3.1/3.3, frontier cloud models), **weak** (small or
  abliterated/uncensored builds that tend to narrate instead of calling), or
  **untested** (unknown family — no warning either way).
- **Context window** — a compact marker (`8K` / `32K` / `128K` / `1M`) of the
  most the model can hold.

These are heuristics meant to steer, not gates — a "weak" model still loads, and
where the backend can report real capabilities it overrides the heuristic.

### Context size and thinking

Two menus beside the model name set how the picked model runs. Each choice is
saved for that model and counts everywhere it runs: chat, agent, subagents,
Compare, the Table and Flows. It takes effect with your next message.

- **Context** — how much of the conversation, files and results the model can
  hold at once, from 8K up to the model's own maximum (up to 1M tokens for
  models that support it). Until you choose, a model on this Mac gets up to 64K
  and a cloud model up to 128K. On this Mac a larger size takes many gigabytes
  more memory, and a conversation that fills it can take many minutes to read;
  Froglips says so and leaves the choice to you. With a cloud model, every
  message sends the conversation again, so a larger size can cost more. The
  meter beside the message box shows the size in use. The menu is there when
  the model's own maximum is known.
- **Thinking** — how long a reasoning model thinks before it answers: **Off**,
  or the levels the model offers, with **Full** as its highest. Less is faster.
  Shown for Ollama models that report that they can think and for MLX models
  whose chat format has a switch or levels for it; a cloud model has
  **Off** only when it lists it. Some models still think for a moment with
  **Off**.

## 5. Memory system

Froglips remembers things across conversations. There are four modes, set in the **Mode** menu of the Memories window (☰ → **Memories**):

| Mode | What it does |
|---|---|
| **Off** | No memory recall. No fact extraction. |
| **Suggest** | Recalls relevant memories for context. You add memories manually via the Memories panel. |
| **Review** | Same as Suggest, plus automatically extracts facts after each turn into a **pending** queue. You review and approve. |
| **Auto** | Same as Review, but facts go straight into the active set, except those from turns Froglips can tell held outside content (see *How extraction works*). Most automatic. |

### How recall works

Before each turn, Froglips embeds your message using `nomic-embed-text`, looks for memories with a cosine similarity of at least 0.55 (the default threshold), and attaches up to 5 to your message in a `<recalled_memories>` block of `<memory>…</memory>` entries, marked as reference data rather than instructions. The chat shows only what you typed.

If no embedding model is available, or the vector search fails, it falls back to keyword search.

With a cloud model, or a custom backend on another machine in your network,
recalled memories (and in agent mode the `recall_memory` tool) are sent only if
**Privacy & safety → Send my recalled memories to cloud models** is on. The same rule
applies to your About You profile and to indexed document excerpts. An Ollama
model counts as a cloud model when Ollama or its stored model files report it
as one (including a copy of a cloud model saved under another name), and also
whenever Froglips cannot tell where it runs.

### How extraction works

After each turn, Froglips asks a small model (`qwen3:4b` if installed, else fallbacks) to extract JSON facts from your message + the assistant's reply. Facts are deduped against existing memories at 0.85 cosine (with the default recall threshold) before insert.

Facts that match a secret pattern are dropped: AWS/OpenAI/GitHub/Slack tokens, JWTs, bearer-prefixed strings, labeled hex blobs and similar shapes.

In **Auto** mode, facts from a turn whose context held attached files, images,
pasted text, document excerpts, tool output, messages imported from a backup or
the summary a continued chat starts with (in this turn or earlier in the chat)
go to the **pending** queue instead, so you approve them first. This also
holds after you switch to another chat and back or restart Froglips: each
saved reply keeps a note of whether such content was in its context. Replies
saved by earlier versions have no such note and count as such content. Auto
mode can
only move the facts from turns it can tell held such content; this reduces
the risk but does not remove it, so use **Review** mode for chats where the
agent read content you do not trust. The extractor reads your message and the
reply as separate, labelled turns, so text in a reply cannot add a turn of its
own; this makes it harder for a reply to pass for something you said.

### Memories panel

Open it from ☰ → **Memories**. Two tabs:

- **Active** — memories that will be recalled
- **Pending** — auto-extracted memories awaiting your approval (in **Review** mode, and in **Auto** mode for facts from turns Froglips can tell held outside content)

You can approve or reject pending memories, delete active ones or move them between conversation, project and global scope, and add one yourself.

## 5b. Multi-model auto-routing

Instead of one active model, you can configure several specialists and let
Froglips pick the best one for each message.

**Turn it on:** in the chat, toggle **Auto-route** (above the composer). A chip
next to the toggle shows which route handled the latest message — `→ Coder ·
qwen3-coder · semantic`.

**Manage routes:** click **Manage routes** (shown while Auto-route is on). A *route* binds a **model +
backend + role** to:
- a **"when to use"** description (read by the classifier),
- optional **keywords** for an instant fast-path (e.g. ` ``` `, `error`),
- optional **example messages (utterances)** — embedded locally so similar
  messages match by meaning in a few milliseconds, no LLM call.

Mark one route as the **default** fallback if you want one; without a default,
messages that fit no route stay with the active model.

**How a message is routed:** whole-word keyword fast-path → semantic match
(utterances) → small-LLM classifier on the active model → your default route.
Only the text you type steers routing; the contents of attached files are
ignored. The first stages are near-instant; the classifier only runs when the
faster stages are unsure, and it can answer "none of these". If nothing routes,
the active model answers (no failure). When the active model is a cloud model
(or one Froglips cannot confirm runs on this Mac) and any route is local (or
not yet confirmed to be cloud), the classifier is skipped so your message is
not sent to the cloud just to pick a route.

**Cloud routes:** cloud models are marked ☁ in the route editor and on the route
chip; a model Froglips cannot place is marked ☁ too and labelled "unconfirmed".
The first time a route would move a conversation that has stayed on this
Mac (or may have) to a cloud model, Froglips asks first and names the provider. A custom
backend on another machine (LAN, VPN or tailnet address) counts as leaving this
Mac for this check. If a message
matches a local route whose model is not loaded while the active model is a
cloud model (or one not confirmed to run on this Mac), Froglips asks before
sending it to the active model instead, and says which of the two it is.

**Configurations:** save a whole set of routes as a named **configuration**
(e.g. "Hybrid cloud+local", "All-local private"), add **notes**, and switch
between them in one click. Duplicate one to fork a variant.

**Test routing:** the **Test routing** box runs the real router on a message you
type and shows the chosen route, method, and similarity score — tune your
utterances/keywords without sending a chat.

**Notes:** fast multi-model switching works best on Ollama (loads models on
demand) and cloud backends; MLX/native routes only switch to the already-loaded
model. Semantic matching needs an embedding model (`nomic-embed-text`); without
one it cleanly falls back to keyword + classifier. Agent mode keeps the active
model (routing applies to plain chat).

## 5c. Project knowledge (RAG)

Point Froglips at a local folder and it indexes the files so the agent can
**semantically search** them via the `search_project_knowledge` tool. Open the
RAG panel from the Knowledge surface. With a cloud model the tool returns
excerpts only if **Privacy & safety → Send my indexed document excerpts to
cloud models** is on.

**Index a folder:** enter a corpus **name**, a folder inside the agent's workspace
(**Choose folder…**, or its **absolute path**), and an optional **glob filter** (e.g. `**/*.{ts,tsx}`), then
**Ingest folder**. Indexing runs on the backend and reports how many files and
chunks it created. Hidden files and folders, files the file tools protect
(credential names such as `.env*` or `credentials.*`, and protected locations)
and, unless the folder itself is there, hidden home folders, `~/Library`
(apart from iCloud Drive and cloud-storage folders) and a settings folder you
moved into your home folder with an XDG variable are left out. Search never
returns stored text of a file these rules leave out, nor of a file in one of
those home settings folders unless the workspace is a folder there that holds
it (the file tools refuse the same files), and what a corpus indexed by an
earlier version stored for files these rules leave out is removed the first
time this version opens its database.

**The corpus manifest:** each indexed corpus shows its **chunk count**, how
long ago it was last indexed, and its glob filter if it has one. When the
source files covered by that filter have changed since the last index, a yellow
**Stale** badge appears next to the corpus name.

**Re-index:** click the ↻ button on a corpus row to re-ingest it from its
recorded folder with its recorded filter. Unchanged files take a fast
copy-forward path (no re-embed), so re-indexing is cheap when little changed. A
stale corpus is also refreshed on the app's daily maintenance pass, always with
its recorded filter; this button is the on-demand path. Corpora indexed before
filters were recorded show **filter not recorded**: they are never refreshed
automatically, and the ↻ button asks which filter to use before re-ingesting.
If the recorded folder has since been replaced by a link, or now resolves to
another place, neither the button nor the maintenance pass reads it; the error
names where it leads, and you can add that folder by its own path to index it.

**Click-to-open hits:** the **Try a search** box runs the real retriever
against a corpus and lists the top hits with their relevance score and a
snippet. Each hit's path is a **clickable link** that opens the source file in
Preview (PDFs) or your text editor (other files). Froglips rebuilds the path
from the corpus's recorded folder and refuses a hit whose file resolves
outside that folder or into a protected location.

## 6. Agent mode

Toggle the **Agent** button next to the chat input. In chat, agent mode runs on
the MLX and Ollama backends, on custom (OpenAI-compatible) backends, and on
OpenRouter models that support tools; the button is off while a Native model is
loaded (Flow cards can still run on the Native backend, §7). How reliably it
works depends on how well the model calls tools; see the **Tool-calling
fitness** badge in the model picker (§4).

The agent has direct access via these tools. Grouped:

**Filesystem**
| Tool | What it does |
|---|---|
| `read_file` | Read file contents (paginated, 64 KB chunks); non-UTF8 → `{binary: true}` |
| `list_dir` | List directory entries with kind + size |
| `search_files` | Recursive grep w/ filename glob. `regex: true` for Rust regex syntax |
| `file_exists` | Check whether a path exists + its kind |
| `edit_file` | Find-and-replace edit on existing files |
| `multi_edit` | Apply N find-and-replace edits to one file atomically |
| `write_file` | Write or overwrite a file (requires approval). Can create a `.env` settings file where there is none; an existing one is never read or changed |
| `read_pdf` | Extract text from a PDF |

**Shell + macOS automation**
| Tool | What it does |
|---|---|
| `run_shell` | Execute via `sh -c` (approval, 30 s default timeout, up to 600 s, optional cwd). With `use_ollama`, the program may use your Ollama models; with `use_mac`, disks and disk images, the clipboard and app settings. Each is asked about on its own unless Full access is on |
| `applescript_run` | Execute AppleScript via osascript (approval) |
| `open_app` | Launch an app by name (approval shows the app's location and signer; only apps in places the shell sandbox write-protects start, such as the system's folders, `/Applications`, `~/Applications` and Homebrew) |
| `open_result` | Show you a finished file or a web app on this Mac: pages in your browser, pictures and PDFs in Preview, sound and video in QuickTime Player, text in your text editor. Folders, programs and other types are only shown in Finder. Asks every time |
| `show_notification` | Native notification (approval) |
| `screenshot` | `screencapture -x -t png`, saved to a path you approve; without a path the image is kept for an hour in Froglips' own folder (`~/.local-llm-app/screenshots`), which the agent's commands and file tools cannot read |
| `clipboard_get` / `clipboard_set` | pbpaste / pbcopy (both require approval; `clipboard_get` does not return content a password manager marks as concealed) |

**Git**
| Tool | What it does |
|---|---|
| `git_status` | `git status --short --branch` |
| `git_diff` | `git diff` (optional `staged: true`) |
| `git_log` | Oneline log (default 20, max 200) |
| `git_show` | Inspect a commit / tag / ref |
| `git_branches` | List local + remote branches |
| `git_commit` | Commit already-staged changes (approval). Hooks are not run; refuses when commits must be signed |

The git tools never run programs a repository names (hooks, filters such as Git LFS, external diff tools, signing programs). Results can therefore differ from your own git: the result then carries a `note` naming the setting. A bare repository nested inside a project is refused.

**Web**
| Tool | What it does |
|---|---|
| `web_fetch` | GET + auto-HTML-strip. Private and link-local addresses are blocked; a web app on this Mac (`http://localhost:PORT`) asks you each time. Asks first for a site you did not name once the task has read files or other content (see *Safety*) |
| `web_search` | DuckDuckGo search (no API key) |
| `http_request` | Generic HTTP w/ headers + body (approval) |

**Code intelligence**
| Tool | What it does |
|---|---|
| `find_definition` | Heuristic regex for fn/def/class/struct/etc. defs of a symbol |
| `find_references` | Word-boundary regex references |
| `format_code` | prettier / rustfmt / black / gofmt / swift-format by extension. Uses the project's settings as data only; a Prettier config written in JavaScript, or one with plugins, is refused (use `run_shell`). Undoable |

**Background tasks + control flow**
| Tool | What it does |
|---|---|
| `task_create` | Start a background `run_shell` task, such as a development server; returns task_id. One you approved in the dialog (or that runs under Full access) runs until it ends or is cancelled; any other stops after 10 minutes, and one that a scheduled, unattended or remote run started also stops when that run ends. All stop when Froglips quits |
| `task_status` / `task_list` / `task_cancel` | Inspect / cancel background tasks |
| `ask_user` | Pause agent and ask you a question in its own window; agent receives your typed answer, or that you chose not to answer |
| `spawn_subagent` | Recursive agent run, depth-capped at 3 |

### Agent presets

Next to the Agent toggle is a dropdown of presets:

| Preset | Tools | Best for |
|---|---|---|
| **General** | All tools | Mixed tasks |
| **Coder** | FS + shell + multi_edit + full git + web | Software work |
| **Researcher** | FS read + write_file/edit_file/multi_edit + git + web + read_pdf | Investigation + reports/summaries |
| **Shell** | run_shell, list, exists, read | Terminal-style tasks |

The dropdown also lists the Critic, Editor, Skeptic and Summarizer roles, made for Flow chains (§7). Each preset comes with a system prompt tailored to its purpose. Switching presets mid-conversation changes the prompt for the next turn.

### Ask first, or Full access

The menu beside the preset in the chat bar says whether the agent asks before
it acts. It is on **Ask first** until you change it.

- **Ask first** — the agent asks as described under *Safety* below. Reading and
  searching never ask: that includes shell lines that only read inside the
  workspace, such as `cd src && grep -rn x . | head`, which then run without
  the ability to write files or use the network.
- **Full access: this project** (for the workspace you chose) or **everywhere**
  — commands, code, tests, builds, file changes, installs, web pages, web apps
  on this Mac, MCP tools and subagents run without asking. The agent still asks
  before it:
  - **deletes for good**, for example `rm`, `git clean` or `git reset --hard`.
    Its own `delete_path` tool moves things to the Trash instead and does not
    ask, and the model is pointed to that first; you are asked if it insists;
  - **sends something out in your name**: messages and mail, `git push`,
    publishing a package, writing to GitHub, or sending data to another site;
  - **spends money**, for example a payment or creating paid cloud resources;
  - **clicks or types in other apps**.

> **The risk of Full access:** a web page or a file can trick a model into
> running something harmful. Froglips judges a call by what it can see: the
> command, the code, the request, or the name of an MCP tool. It cannot see what
> a program or script does once it runs, so one of those could delete or send
> something without a question. Use it for work you could restore, and keep
> backups.

Turning it on shows this risk and asks you to confirm. It stays on, also after a
restart, until you change it back; a change takes effect at once, also in a run
that is going. While it is on the menu is highlighted. What stays the same: the
shell sandbox and the protected files, a project policy's own deny rules, the
audit log (which marks these calls *full access*), **Undo** for file changes,
and **Stop**. Flows and messages from outside do not get it: they follow their
own settings.

### Safety

With **Full access** off:

- Every `run_shell`, `write_file`, `edit_file`, `multi_edit`, `make_dir`, `move_path`, `copy_path`, `delete_path`, `applescript_run`, `clipboard_set`, `open_app`, `git_commit`, `kill_process`, `agent_undo`, and `spawn_subagent` call asks for your approval unless an advance approval you chose covers it (**Approve all this session**, **Allow remaining routine actions for this task**, a policy entry, or a Flow card's auto-approve box). An `http_request` carrying a request body asks every time in chat too, even when you've approved a session. No advance approval covers `delete_path`, `kill_process`, `agent_undo` or `clipboard_set`: they ask every time, and an auto-approved Flow card refuses the first three. `kill_process` names the program, its file and the exact signal before you answer, and never ends Froglips itself or its model and MCP servers: stop those in the app.
- The confirm dialog shows a `destructive` / `privileged` / `pipe-from-network` badge for risky patterns (e.g. `rm -rf /`, `sudo`, `curl … | sh`), and `outside tool` for a tool of an MCP server, which Froglips cannot check.
- The confirm dialog lists everything the call runs with, in full: the whole command, code or script with its line breaks and working folder, a request's method, headers and body, every argument of an MCP tool, every file a multi-file write or patch touches, for a multi-part edit each edit's replace-every-match setting when it is given, and the whole text a write, edit or patch puts in place, however long (a very long one is shown without colors, never cut short). Hidden, text-direction and control characters appear as labels such as ⟦ZWSP⟧ or ⟦RLO⟧, with a warning. The dialog says which chat, Flow card or subagent asked, and how many more requests are waiting; requests are shown one at a time and each answer goes to the request on screen. **Allow** stays inactive for a moment after a request appears, and on a long request until it has been scrolled to its end with the trackpad, mouse or keyboard (Tab reaches the request so the arrow and Page keys can scroll it). The dialog opens at the top of the request with **Deny** focused, above any panel that is open. Nothing inside the dialog scrolls on its own (a long diff or address makes the dialog itself longer), so the end of the dialog is the end of the request. Pressing Stop answers every waiting request with a refusal.
- **If a window covers the request** — when a program the agent started (a game it wrote, a test browser) has a window over the confirm dialog, **Allow** waits and the dialog names the program. Move or close that window, or click **Stop** in the dialog to stop the program; **Allow** comes back a moment later. **Deny** always works, and your own apps' windows don't matter.
- **Questions from the agent** (`ask_user`) open in their own dialog, marked as written by the AI model, in the window whose chat or Flow asked. Do not type passwords, API keys or codes there: an answer that looks like one needs a second click. Choose **Don't answer** to refuse; the agent is told you declined. After you answer a question, every request to a website in that run asks first, even to a site you named or allowed for the run earlier.
- **"Trust this task" (per-run)** — on a normal-risk confirmation dialog you can tick **Allow remaining routine actions for this task** before clicking **Allow**. For the rest of *that single agent run* routine normal-risk calls (ordinary file writes, reading shell commands such as `git status`) auto-approve so you aren't clicking through each step of a multi-step task. It is scoped to the one run (it resets when the run ends), and it deliberately does NOT cover destructive or privileged calls, irreversible tools, code (`run_code`, background tasks, AppleScript, launching an app, commands that run project scripts such as `npm test`), the `remember`, `clipboard_set`, `open_result`, `workflow_save_skill`, `workflow_delete_skill` and `create_flow` tools, screen captures (`screenshot`, `cu_screenshot`), a new `.env` file, a web app on this Mac, a program that uses Ollama, MCP tools, or requests to sites you did not name — those always re-confirm. Once files in a project have been changed without asking you (under this option, **Approve all this session → writes/edits** or your policy, in any chat, subagent or Flow card), commands that run project code (`npm test`, `cargo build`, `make …`) ask again in that project, even if you approved them for the session, chose approve-all for commands, or listed them in your policy, because the change may have rewritten what they run. Each such command asks once; after you allow it, it is covered again until the next unasked change. This is remembered across restarts (for the 64 projects most recently changed this way) and in every window, including detached chat windows. The checkbox is hidden on non-normal-risk dialogs so it can never silently waive a dangerous action.
- **Sites you did not name** — once a task has read your files, the clipboard, memories, search results or any web or tool output, a request to a site you did not mention yourself (a fetch, search, API call or browser visit, and typing or clicking on a page open in the agent's browser) asks first and shows the full address, because the address, and any headers or body, reach the site. Text you paste into a chat message, dropped files, imported skills (when the task may load them), MCP servers, recalled memories and your About You profile count as such content from the start. A Flow card's own prompt is your saved setting, so pasting it into the card editor changes nothing. Tick **Allow <site> for this run** to stop being asked about that site until the run ends. A site counts as named when you type it in your message; a site that only appears in a page, file or pasted text does not (pasting just a link on its own does count). This also holds when you regenerate, retry, edit or resume a message, after a restart too; a message saved by an older version names no site when sent again. A site you named is free only until the task holds anything from your Mac or your accounts (files, command or code output, MCP tool results, subagent answers, text you pasted, dropped files or pictures, answers from a saved API, memories or your profile, or earlier messages after a restart): after that, a request to it asks once (tick **Allow <site> for this run**), except opening the exact address you typed or the site's front page over https. After the app restarts, sites from earlier messages in a chat no longer count, so you may be asked once more. If a site redirects to another site, the agent is told the new address instead of being taken there, and a request to it asks like any other; in the browser, a page that tries to move to another site (by redirect, refresh or script, also after a click) is stopped before that site is contacted. Remote messages refuse such requests, and Flow cards send them only to the sites listed in the card's editor (taken from its instructions; check that list), unless you allowed any site for that card. Because imported skills and MCP servers count as outside content, a Flow card with web tools on a Mac that has them may need its sites listed or allowed when you arm it.
- **Three things ask you every single time**, whatever you approved before: creating a new `.env` file, opening a web app on this Mac, and running a program that may use your Ollama models. In a Flow you started, the question comes to you even when the card is auto-approved; a scheduled Flow, with nobody to ask, is refused. Before you allow one, check the values in the `.env` file, that you know what runs at the address, or that you trust the program: Ollama cannot stop a program that may use it from changing or deleting models.
- **Path-aware risk escalation** — writes (including multi-file writes, patches, moves and copies) targeting `/etc/`, `~/Library/Launch{Agents,Daemons}/`, shell rc files (`.zshrc`, `.bashrc`, …), `~/.ssh/`, `~/.aws/`, `~/.gnupg/`, `.git/config`, `.git/hooks/`, `.gitattributes`, or any `.app` / `.command` / `.terminal` / `.workflow` / `.tool` bundle (root OR internal) are automatically classified `destructive`. The chat agent's session-level **Approve all this session → writes/edits** toggle CANNOT waive these — they always show the explicit confirmation modal with the loud red badge.
- Path traversal (`..`) is collapsed before risk classification so `~/foo/../../etc/hosts` doesn't slip through as "normal". Symlink escape (including a link swapped in after the check), writes inside `.git` folders (or any folder git takes for a git directory) and a project's `.froglips` policy folder, reads/writes to `~/.ssh`, `~/.aws`, `~/Library/Keychains`, `.env*`, sudoers, browser profiles, `.netrc`, `gh`/`gcloud` config, etc. are blocked by the Rust side for the file tools, regardless of UI risk.
- Writes to a hidden folder in your home folder (`~/.something`) or to `~/Library` (unless the file is inside the workspace you chose), moves of a folder that holds protected files (such as `~/.config`), and file names that use look-alike characters always show the red `destructive` badge. In chat the AppleScript tool asks every time, because a script can drive other apps.
- **Shell sandbox.** How far a command or code from `run_shell`, `run_code` and `task_create` may write depends on who let it run. One you allowed in the dialog writes anywhere except the protected places named below and app and tool settings in your home folder (hidden entries, and `~/Library` apart from iCloud Drive and `~/Library/CloudStorage`). With **Full access** on, only the protected places are refused. One you were not asked about (approved automatically, or in a scheduled, unattended or remote run) writes only in the workspace (with no workspace set, your home folder without its hidden folders, `~/Library` and a settings folder you moved with an XDG variable such as `XDG_CONFIG_HOME`), temporary folders, package and build caches (Cargo, pip, Go, Gradle, Maven, Yarn, pnpm, Bun, Dart, NuGet, Zig, Stack, Cabal, Hex, Ivy, Coursier, Julia, Poetry, Composer, Android and Xcode's DerivedData; the full list is the `cageWrites` part of `security-manifest.json`) and the folders you add under Agent settings › **Folders commands may write to**; a refused write comes back with a note naming the path and what to do. No command, Full access included, changes the caches that npm and `npx`, uv, Deno, Homebrew, Playwright, Puppeteer, Cypress and Electron run code from, or the ones developer tools and test runners keep in the shared temporary folders: commands get caches of their own for these (browsers you already downloaded are copied over; packages download again the first time). Unless you allow that one command to (the approval window says so; with **Full access** on it needs no answer), they can't attach, mount, unmount or eject disks (FAT and exFAT drives included), make disk images, use network shares (`hdiutil`, `diskutil`, `mount`), change app or system settings (`defaults write`) or use the clipboard. No command can stop, freeze or look into other programs (Froglips included; the arguments and environment of programs that aren't part of macOS can still be read), or use the macOS permissions you gave Froglips (Accessibility, Screen Recording, Automation, microphone, camera, Full Disk Access), and everything a command starts, background programs included, stops when the command ends and when Froglips quits (if Froglips is force-quit or crashes, when it next starts). A server that has to keep running goes in a background task (`task_create`): one you approved in the approval dialog runs until you or the agent cancel it, any other stops after 10 minutes (one a Flow or remote run started also stops when that whole run ends), and all stop when Froglips quits. The variables you give a local MCP server, Keychain-saved ones included, are in that server's environment while it runs, where other programs you run, commands the agent runs included, can read them: give a server only the tokens it needs, and give a server that reads `NAME_FILE` variables its tokens as files (see MCP servers). If your project is in Desktop, Documents or Downloads, macOS may ask whether a command's program may use that folder. The sandbox is also set to keep them from reading your keys, tokens, password managers, shell history or browser data; from changing the listed shell, terminal, editor, REPL and tool startup files (also where a linked dotfile really lives, or the links leading there, zsh's startup files (`.zshrc`, `.zprofile`, `.zshenv`, `.zlogin`, `.zlogout`) and compiled `.zwc` files in any folder), the folders your startup files put on `PATH` (other than your home folder, the folders above it, its top-level folders such as Documents, relative entries and folders inside a project folder you chose as the workspace) or the files they source (also through helper variables, loops and continued lines), the scripts and programs they run by path or name in variables such as `EDITOR`, `PAGER`, `BASH_ENV` or `GIT_CONFIG_GLOBAL`, and the scripts your git settings and `!` aliases run (such a file stays protected inside a project you chose, too, unless the project's build makes it: edit it yourself), what links in protected folders lead to (up to a limit on how many entries are checked, and not when a link leads to a broad folder such as your home folder, Documents or `~/.config`), or your Python user site (`~/Library/Python`, `~/.local/lib`); from creating the missing folders those files would sit in; from adding or changing programs in Homebrew's or `/usr/local`'s folders, installed toolchains (rustup, nvm, pyenv and other version managers, `~/bin` and other program folders in home), apps in Applications or downloaded models; from reaching the app's model servers (Ollama's port, unless you allow that one command to use it, the MLX and llmpm servers', and custom backends, remote MCP servers and chat and mail servers you saved with an address on this Mac) or the browser tool's Chrome (a command or background task keeps the rules it started with, so an MLX or llmpm server started, or a backend saved, after it began stays reachable to it); unless **Full access** is on, from connecting to a debugger, browser DevTools or Jupyter port that one of your own programs already has open (debugging a program the agent starts itself works; one you open later is not closed to a command already running); from listening on the port of a proxy on this Mac; from sending commands to Hammerspoon, SketchyBar or MacVim; from using your SSH agent; and from opening apps, files or web addresses with `open` (LaunchServices), sending Apple Events to other apps, or running `osascript`, `automator`, `shortcuts`, `crontab`, `at` or `batch`. Other servers on this Mac stay reachable, because dev servers and databases have to be: one that runs whatever it is sent without a password (a REPL server, an open database, an automation tool's web server) lets a command act outside the sandbox, so give it a password or stop it while the agent works. The sandbox reduces what an approved command can do but does not remove the risk, so approve only commands you trust. Many installs need to run in your own terminal (or, for models, the app), among them installers that set up something in a hidden folder in your home folder (for example `~/.nvm` or `~/.oh-my-zsh`), `brew install`, global npm, pnpm, Bun and Deno installs (also into `~/.npm-global`), `go install`, `pip install --user`, `cargo install`, `git config --global`, changes to your dotfiles, `gem install --user-install` of packages with programs, installing Python packages outside a virtual environment, or Ruby gems outside the project's own gem folder, into a Python or Ruby that comes from Homebrew, a version manager (pyenv, rbenv, RVM, asdf, mise and the like) or conda's base environment, `--user` Jupyter kernel installs, first corepack downloads, new toolchains or version-manager versions (also a Gradle version the wrapper hasn't downloaded yet, sbt's first download of a version and Kotlin/Native), new apps and model downloads into the shared Hugging Face cache. A virtual environment in your project still works with a Python that is already installed, and a folder on `PATH` inside a project folder you chose as the workspace stays writable for its builds. If the sandbox can't start on your Mac, the Privacy & safety panel shows why (it is also written to the app log), and the shell, code and AppleScript tools don't run until it works again; you can run the command in your own terminal.
- **The file tools skip home settings without a workspace.** While no workspace is chosen (or the workspace is your whole home folder), the file tools, search, folder watches and document ingest skip hidden folders in your home folder (`~/.something`), `~/Library` (except iCloud Drive and `~/Library/CloudStorage`) and a settings folder you moved into your home folder with an XDG variable (such as `XDG_CONFIG_HOME=~/cfg`). To work in one of them, choose it as the workspace.
- Content the agent reads from outside the model — files, PDFs, the clipboard, web pages, and git output — is scanned for known prompt-injection patterns before it reaches the model, and a match is marked with a warning. This helps the model spot planted instructions but does not catch every one.
- Subagents do not inherit your session-wide "approve all" choices; their shell and write calls ask again unless your policy covers them (in a Flow card, the card's own setting applies).
- **MCP server tools require confirmation** — a session "approve all" or a policy does not cover them. The exception is a Flow card with **Auto-approve this agent's tool calls.** and **Let it send requests to any site** ticked, which runs them without asking (see §7).
- The agent loop manages the model's context window for you: on long runs it trims oversized tool results and summarizes the oldest turns, so a small-context model is less likely to overflow mid-task (the budget is an estimate).
- If tool calls keep failing turn after turn, the agent stops with a clear message rather than burning its whole iteration budget retrying.
- An optional **workspace root** confines the agent's file tools (read, write, search, watch, ingest) to a chosen directory. Shell commands and code start there and are limited by the shell sandbox, not by the workspace, apart from plain reading commands such as `cat` or `grep`, which are mostly kept to it (see the 0.14.38 changelog). Set in agent settings (⚙).

### Agent settings (⚙)

The cog button next to the Agent toggle opens a panel:

- **Workspace** — sets the folder the agent's file tools work in (shell commands start there). Persisted across app restarts.
- **Folders commands may write to** — folders outside the workspace where shell commands and code may write also when you were not asked about them (for example a second project or a build output folder). **Add folder…** opens the macOS folder picker; your home folder, system folders, folders many apps share (`~/.config`, `~/Library`) and folders that hold startup or settings files can't be added. **Remove** takes one out again. The agent can't add folders itself.
- **Approve all this session** — chat-mode only. Two checkboxes (shell routine commands only / writes-and-edits) bypass per-call confirmation for the rest of the chat session. "Routine commands" are a fixed list of reading and build commands (`git status`, `git log`, `ls`, `cat`, `cargo test`, `npm run <script>`…) written without shell operators, environment prefixes or paths outside the workspace, and run in the workspace; anything else still asks. Reading git commands run with the repository settings known to start other programs (hooks, pagers, editors, help viewers, signing programs and the like) switched off; asking git for a help page (`git log --help`) is never routine and asks each time. Destructive-risk calls and sensitive-path writes still gate explicitly (see *Path-aware risk escalation* above). Workflows use a different model — the per-card **Auto-approve this agent's tool calls.** checkbox, see §7 — and there is no equivalent session-level toggle on the Workflows surface.
- **Allowed tools** — restrict which tools agent mode may use; the list is saved on this Mac and applies to every chat (a preset with its own tool list uses that list instead). Tools switched off in Skills & Tools are never offered or run, whatever this list says — in chat, Flow cards and remote messages alike.
- **Approved commands** — appears once you've checked "Also approve `<command>` this session" on a confirm dialog. It remembers that command form only (for example `git log`), never every command that starts with the same word, and is cleared when you switch chats.
- **Updates** — **Check now** checks for a new version, installs it and relaunches the app (from the main window only).
- **Computer Use** — opt-in toggle for desktop control (see below). Off by default.

### Tests before the agent finishes

When the agent changed code and says it is done, Froglips runs that project's own tests first: `npm test` (or `pnpm`, `yarn`), `cargo test`, `go test ./...`, `swift test`, `node --test`, `pytest` or Python's `unittest`, whichever the nearest project folder has. The command asks for your approval like any other, and **No** ends it for that run.

- **They pass:** the agent sums up its work and the run ends.
- **They fail:** the agent reads the output, fixes the code and the tests run again, three times at most. If they still fail, a note under the answer says so. What you asked for comes first: when a fix would go beyond it, or a test was already broken, the agent leaves it and tells you.
- **They cannot run**, or take longer than 10 minutes: a note says the work is untested.
- If test files were changed after a failure, the note names them, so you can see that the test was not simply bent to pass.

It works in chats, not in Flows (a **critic** card has its own check command). Changes to text files alone do not start it, and a project without tests is left as it is. Turn it off under ⚙ **Agent settings → Advanced → Run the project's tests before finishing**.

### Computer Use (macOS desktop control)

Lets the agent **see your screen and drive the mouse + keyboard** to do things no API covers — click through a native app, drag a file. When you allow a step, Froglips gives the screen back to the app that was in front before it, so clicks, typed text and key presses go there. Typed text and key presses go only to the app the approval names, never to Froglips. When the next step needs your answer, the Froglips icon in the Dock bounces. It's a perceive→act loop: the agent takes a screenshot, looks at it, performs one action, screenshots again. **Off by default**, and wrapped in independent safety gates.

**Turn it on:**

1. Agent mode → settings (⚙) → check **Computer Use**.
2. Click **Grant Accessibility…** and add **Froglips** under System Settings → Privacy & Security → **Accessibility**. (The first screenshot also triggers the **Screen Recording** prompt — allow it, then quit and reopen Froglips.) Without these grants every action fails closed with a clear message rather than silently doing nothing. macOS keeps these permissions until you remove them in System Settings → Privacy & Security; remove them when you stop using Computer Use.

**Using it:** just ask in plain language ("open System Settings and turn on Night Shift"). The agent calls `cu_screenshot` to see, then `cu_click` / `cu_type` / `cu_key` / `cu_scroll` / `cu_drag`. Coordinates come from what it sees, so it re-screenshots after each change instead of guessing.

**Safety — these gates are all required:**

- **Opt-in** — the `cu_*` tools don't exist for the model until you enable the toggle. When off they're hidden from the agent AND blocked even if it tries to call one.
- **Per-action confirmation** — every screenshot, click, drag, scroll, typed text and key press asks first, each time. Only pointer moves can be covered by **Allow remaining routine actions for this task**. With **Full access** on, screenshots, scrolling and pointer moves run without asking; clicks, drags, typed text and key presses still ask. The approval names where the action lands: the app behind Froglips that a click at each point reaches (as macOS reports it, or "the menu bar of" that app), or the app that typing goes to.
- **Never on Froglips itself** — Froglips steps aside for the app behind it before it clicks, drags, scrolls, moves the pointer or types. If a Froglips window is still the front one at the point (for a drag, anywhere along its path), the action is refused, and so is any input while Froglips is showing a consent question or its picker for a folder commands may write to. A click, move, scroll or drag on the menu bar's app menus works on the app behind Froglips; it is refused only while Froglips itself is still in front, because those menus are then its own. Status icons of other apps on the menu bar can be clicked either way.
- **Paused while some macOS prompts are up** — while one of these macOS prompts is on screen, no click, move, scroll, drag, typing or key press is sent, wherever it is aimed: privacy or automation access, a keychain or administrator password, Touch ID, accessibility or location access, opening a downloaded app, signing in to a file server, allowing an accessory to connect, Bluetooth pairing or file sharing, a Wi-Fi password, or a Wi-Fi sign-in page. Answer the prompt yourself, then let the agent continue. Other prompts, such as a request to allow notifications, are not detected; clicks, drags, typed text and key presses still ask you first. Typed text and keys go only to the app the approval named (the front app with a window that is not Froglips); it is brought to the front first, and if it has quit or cannot be brought forward nothing is sent. Because keys go to that one app, system-wide shortcuts such as switching apps or opening Spotlight do not work through `cu_key`.
- **Bound approval token** — each action is cryptographically bound to its exact coordinates/text, so the action that runs has exactly the coordinates, text or keys you approved.
- **macOS Accessibility** — the OS gates input control behind a permission only you can grant.

Stop a run any time with the Stop button — it halts before the next action.

Screenshots go to the model you use; with a cloud model, each one is sent to that provider.

### Metrics

While the agent is running, a small pill shows what it is doing (thinking, or the tool it is running), the iteration count and the elapsed time. Hover over it to see how many times each tool was called. Updates live.

### Tool history

The **History** button in the agent toolbar opens a slide-out panel listing every tool call in the current conversation with name, ok/err status badge, collapsible args + JSON result. Useful for debugging agent runs.

## 7. Workflows

Workflows turn single agents into multi-agent pipelines. Open it from the
sidebar (the **Flows** entry).

- **The landing** — the Flows landing leads with **Your Flows** (saved/ongoing
  workflows) in the middle column. Ready-made **Templates** live in a
  right-hand rail that scrolls on its own, drag-resizes by the grab handle on
  its inner edge, and collapses to a thin reopen tab via the **✕** in its
  header (width + open/closed persist per view). The Table landing works the
  same way, with its persona templates in the rail.
- **Create a workflow** — click **+ New Flow**; it opens as "Untitled workflow",
  and you can rename it in the name field at the top of the editor.
- **The table-top** — the open canvas is your workspace. A **card deck** sits in
  the corner; the top card is the "new agent" affordance.
- **Add an agent** — click the deck's top card. A centered form opens: pick a
  name (auto-generated, editable), a role/preset, a model (defaults to the
  system default), an optional **System prompt** (overrides the role/preset's
  system prompt for this card only — leave blank to inherit from the preset),
  its **Instructions**, and an optional tool allowlist and schedule. There's also an
  **Auto-approve this agent's tool calls.** checkbox — see *Approval* below. Save and the configured
  card lands on the canvas.
- **Per-card system prompt** — the role/preset (Researcher, Coder, etc.)
  supplies a system prompt by default. When three cards share the same role
  they share the same system prompt, which is sometimes wrong (e.g. you want
  one Researcher to write a specific filename suffix and another to be terse).
  Fill the per-card **System prompt** textarea to override the preset for that
  card only. Whitespace-only falls back to the preset.
- **Wire the chain** — drag from one card's right handle to the next card's
  left handle. The chain runs left→right; each card's final output is handed to
  the next card as its input.
- **Run** — the **Run workflow / Stop** button lives in the global top-bar
  (next to the theme toggle, parity with the chat ModelPicker layout). It runs
  the whole chain. A single card's **Run** button on the canvas runs just that
  card (disabled for mid-chain cards, which have no upstream input on their
  own). Per-card live status (`idle / running / done / failed`) renders in the
  right-hand status panel.
- **Disconnect cards** — click any edge line between two cards to highlight it,
  then click it again within 3 seconds to disconnect them. React Flow's select+Delete
  doesn't survive the editor's re-render, so click-to-disconnect is the
  reliable affordance.
- **Approval — per-card auto-approve** — each card has a single **Auto-approve
  this agent's tool calls.** checkbox in its form (no global session-level toggles, no
  run-panel checkbox). When the box is ticked the card runs its tool calls
  without asking during the workflow run — including `run_shell`,
  `applescript_run`, MCP tools and the card's verify command. The file tools'
  protected-path checks and the shell sandbox still apply. Irreversible tools
  such as `delete_path` stay refused, and so does any call the risk check marks
  destructive or piped from the network (for example a write to a protected,
  startup or settings location, or a destructive shell command); MCP tools are
  not affected by this. The risk check only recognises known patterns, so the
  card can run any other command its tools allow; tick the box only for cards
  whose tools and instructions you trust. The `remember`, `clipboard_set`,
  `workflow_save_skill`, `workflow_delete_skill` and `create_flow` tools need
  you for every
  call, whether or not the box is ticked: in a run you start, each call
  opens the approval window over whatever view is open (only your **Allow**
  runs it; no answer within 10 minutes counts as no), and a scheduled run does
  not offer them to the card at all. The tool picker marks them **asks you**
  and the review step lists them. When the box is NOT ticked, a run you start
  with **Run workflow** first lists the tools (and any verify command) the card
  needs approval for. **Approve and run** allows them for that one run, within
  the limits above; the card itself stays as it was. A scheduled run has nobody
  to ask, so a card that needs such a tool fails at the start with a message
  saying so. The flag persists with the card.
- **What to work on** — when a card's instructions speak of your question, goal
  or request, as the built-in templates do, the window before the run has a box
  for it. Every card sees what you type; it is not saved with the Flow.
- **Approved folder** — turning on auto-approve, setting a schedule or arming a
  card records the workspace folder that is open at that moment. Such a card
  only runs in that folder: if the workspace has changed, a manual run asks you
  to approve the new folder first, and a scheduled run is skipped with a desktop
  notification. Cards saved by an older version have no recorded folder yet;
  run the flow once by hand (or press **Approve for this folder** in the card)
  before its schedule can fire. The workspace cannot be changed while any agent
  run, in any window, is in progress.
- **Local data and the web** — a card with web tools shows whether it can reach
  the web and, when it can also see data from this Mac (or gets it from an
  earlier card), says so. Unless you tick **Let it send requests to any site**,
  once the card has read local data, a web page or another card's text, its
  requests only go to the sites the card lists from its instructions (shown
  next to **Let it send requests to any site**; check that list before you
  arm or run the card); others are refused, because nobody is there to
  approve them during a Flow. Each listed site counts exactly as written
  (letter case, a trailing dot, a leading `www.` and other spellings a
  browser reads as the same address are ignored) and covers none of its
  sub-domains; an address with a wildcard, such as `https://*.example.com`,
  names no site, and the card's safety panel lists any such address. You are
  asked once, before its first manual
  run. Shell commands (including a verify command) and MCP tools reach the
  network on their own, so the site limit does not cover
  them; the card says so. A card that runs them with auto-approve therefore
  runs only once you tick **Let it send requests to any site** for it: a manual
  run asks first, and a scheduled run is skipped with a notification.
- **Ask me before the next card** — in a card's Advanced section you can enter a
  yes/no question. Froglips itself asks it when the card finishes, over whatever
  view is open, and shows what the card reported. Only **Yes** continues; No,
  closing the question, Stop, or 10 minutes without an answer ends the flow.
  Starting a run part-way through a flow asks the questions that come before.
  The authorization cards in the security templates use this, and saved copies
  of those templates get it automatically.
- **Import** — an imported Flow gets new card ids and arrives switched off: no
  schedule, no auto-approve, and every card marked for review. A card waiting
  for review cannot run and its model is not loaded until you open it and press
  **Arm this card**. The banner lists everything you are approving: the tools
  (including a role's tools, or "every tool"), every model and backend it can
  start, the schedule, the full verify command with its length, the folder and
  its web access. A card with a verify command is armed only after you tick that
  you have read the whole command. A verify command must be one line of visible
  text. The field takes one line; pasted lines are joined with `&&` only after
  you see the result and press **Use this**. A command with line breaks, tabs
  or invisible, blank or direction-changing characters (for example from an
  older version or an imported Flow) is shown with each hidden character
  written out, cannot be armed or saved until it is fixed, and never runs. If
  a verify command is refused or cannot start, its card fails. Exports leave
  out each card's approved folder and its site choice (**Let it send requests
  to any site**). Invisible characters in a card's other
  text (instructions, system prompt, critic and branch prompts) are removed on
  import, and the import notice names the cards they came from. A card you edit
  shows any such characters under its text boxes, where **Remove them** clears
  them; a run removes them before the model reads the card.
- **Navigation keeps runs going** — leaving the Workflows view does not stop a
  run. Come back to Flows to watch it or press Stop. Reloading the window, or
  **Retry** after a crash, stops it.
- **Folder not available** — while the chosen workspace folder cannot be
  reached (for example an unplugged drive), Flows shows it by name, does not
  record approvals for it, and does not start a run. It picks the folder up
  again on its own once it is back.
- **Run History** — click the **History** button to open a panel of this
  workflow's past runs (manual and scheduled). Each entry records when it ran,
  its overall status, and a per-card summary you can expand to see what each card
  produced — so you can review an unattended scheduled run after the fact. A
  one-off **Test** run against typed sample input is deliberately *not* recorded.
- **Schedule** — a card with a schedule triggers the workflow unattended. A
  card must explicitly opt into auto-approve for its declared tools to
  auto-approve on a scheduled run; everything else still hits the deny-all gate.
  A scheduled run only starts when every card it covers has passed review and
  the workspace is the folder its auto-approved cards were approved for; it is
  also skipped while the chosen folder is unavailable (for example an
  unplugged drive). A skipped run shows one desktop notification saying why.
  **Scheduling needs the app open + the Mac awake.** There is no background
  service: the scheduler and the agent loop both live in the running app, so a
  flow only fires while Froglips is open and the machine is awake — not if the
  app is quit or the Mac is asleep. The trigger is handled at app scope, so it
  no longer matters which view (Chat/Table/Flows) you happen to be on.
  With auto-approve, scheduled runs approve the same tools as manual runs,
  `run_shell` and MCP tools included; irreversible tools (`delete_path`,
  `kill_process`, `agent_undo`) and calls the risk check marks destructive or
  piped from the network are always refused, because nobody is there to
  confirm them, and the `remember`, `clipboard_set`, `workflow_save_skill`,
  `workflow_delete_skill` and `create_flow` tools are not offered to the card. Schedule only cards whose tools you would let run without
  you, and give an auto-approved card only the tools it needs.
- **Schedule grammar** — `every <n>m`, `every <n>h`, `daily HH:MM`,
  `weekly <days> HH:MM` (for example `weekly mon,wed,fri 09:00`) or
  `at YYYY-MM-DDTHH:MM` (once); times are in your Mac's local time. The card
  form's schedule picker writes these for you. The form validator matches what
  the Rust scheduler accepts; an invalid schedule disables Save with an inline
  hint.

## 7b. MCP servers (Tools)

Click **Skills & Tools** in the sidebar, open **Toolsets**, and click
**Browse / add servers** to open the MCP server browser. MCP (Model Context
Protocol) servers are external tool providers — once you connect one, its tools
become available to the **agent** alongside Froglips's built-in tools. The
browser has an **Installed** tab and a **Browse** tab.

### Browsing and adding a server

1. Open **Browse** and type in **Search MCP servers…**. The search runs on the
   official MCP registry (`registry.modelcontextprotocol.io`) and looks at
   server names; **Show more** loads the next ones.
2. Each card shows the server's name, description, and a transport badge
   (`remote` / `package`). Click **Add**:
   - **Package servers** (npm or PyPI) prefill a launch command — `npx` for npm,
     `uvx` for Python.
   - **Remote servers** open the add form with the endpoint URL prefilled.
   - A server with no npm or PyPI package shows **Open ↗** instead of **Add**,
     which opens its homepage.
3. The add form lands on **Installed** with the fields filled. If the server
   needs values only you have, such as a folder or an API key, a line above the
   form names them. Review and click **Connect**.

### Adding a server manually

On **Installed**, click **+ Add manually** and choose a type:

- **Local (stdio)** — a **name**, a **command** (e.g. `npx`), space-separated
  **args** (e.g. `-y @modelcontextprotocol/server-filesystem ~/dir`), and an
  optional **env JSON** field. Local servers run with your full user
  privileges and can use the macOS permissions you gave Froglips (such as
  Screen Recording, Accessibility or Full Disk Access) — only add commands
  you trust. The command runs only from a copy
  in a place the shell sandbox write-protects or your account cannot write,
  such as Homebrew, the system folders or `~/.local/bin`; a copy in a folder
  the agent's commands may write is refused with a message naming it.
  `npx`, `uvx`, `bunx` and `deno` keep the
  packages they download in Froglips' own data folder (unless the server's own
  variables name another folder), so a server's first start downloads its
  package (and, for `uvx`, a Python) even if you have it installed already. The command and args are saved in
  Froglips's settings file; the env values are stored in the **macOS
  Keychain** when it can be used, otherwise in a file only your account can
  read. Saved values are given only to the same command and arguments: if
  those change, the values are dropped and you enter them again. While a
  server runs, other programs you run, the agent's approved commands
  included, can read its environment, and the server's row says which
  variables are there. For a server that reads a value from a file named in
  a `NAME_FILE` variable, list `NAME` under **give as files**: Froglips
  writes the value to a file only your account can open, in its own data
  folder where agent commands can't read, gives the server only the path in
  `NAME_FILE`, and removes the file when the server stops. A name typed in
  another letter case (`api_key` for `API_KEY`) means the variable it
  matches, and the path variable takes that variable's spelling; when two
  variables differ only in letter case, type the name exactly (two spellings
  of one `npm_config_` setting are refused, since npm reads either). The start
  dialog shows which variables go as files and which stay readable in the
  environment.
- **Remote (URL)** — a **name** and a streamable-HTTP endpoint URL
  (`https://…/mcp`). An optional **bearer token** is stored in the **macOS
  Keychain** (with a `0600`-file fallback), never in plaintext settings. A
  token is tied to the server address it was saved for: it is saved only once
  the connection works, and it is never sent to a different address saved
  under the same name (the form tells you when a saved token won't be used —
  paste it again to reconnect). Don't put keys in the URL itself; use the
  token field.
- **Connect with browser** (remote) — signs in with OAuth instead of a token.
  If the server sends you to sign in on a different site, Froglips first asks
  you to confirm, showing both addresses; **Cancel** is the default button, so
  pressing Return does not continue. A public server can't direct the sign-in
  to an address on your own machine or local network. A pasted token is used
  as given: an earlier browser sign-in is never quietly used in its place.

The first time a server starts or connects, Froglips asks in a separate
window whether to allow it, showing the program, every argument and every
variable with its value in full (or the server's whole address and the host
it reaches). Hidden characters, right-to-left letters, emoji, letters and
digits drawn like plain ASCII ones (such as a dotless `ı`), a letter of
another script inside a word (such as a Cyrillic `а` among Latin letters),
and a word mixing scripts or made only of letters that look Latin are shown
as codes such as `\u{202e}`. A token, base64 secret or private key under a secret name such
as `API_TOKEN`, a token or token-like password inside an address, and a
credential field inside JSON (such as a key file's `private_key`) are shown
as kind, length and last four characters, for example
`<hidden credential, 40 characters, ending abcd>`; JSON in base64 is shown
decoded the same way. Any other value is shown whole: a password with
symbols, for instance, could be code, so it is shown. A launch too long to
show in full on the screen Froglips is on (or the one with the menu bar, if
shorter) is refused; put long arguments or values in a configuration file or
a script instead. If the screen is too small for any confirmation, Froglips
says so; move it to a larger screen.
With the proxy on, its question follows in a second window. **Cancel** is the
default button. When Froglips opens, it starts automatically only servers it
recorded as allowed this way; one you have not allowed yet (for example a server saved by
an older version) is skipped with a note in Health until you start it once
from Skills & Tools. You are asked again if its program, arguments, any
variable or its address change. Saved variable values are used only with the
variables they were saved with: if a server's settings change another
variable or enter one of them again, its saved values are dropped and must be
entered again.

Server names use letters, digits, `-` and single `_` between them; other
characters are replaced with `-`. With the anonymizing proxy on (Privacy & safety
panel), Froglips' connections to remote servers (other than one at
`localhost`, `127.0.0.1` or `::1`) and its own sign-in requests go through the
proxy, but a browser sign-in page opens in your browser, which does not use
Froglips' proxy. A server on your local network can't be reached through the
proxy, so Froglips says so instead of connecting directly. A local (stdio) server is a separate program: Froglips
gives it the proxy settings, but it could ignore them. So with the proxy on,
starting a local server first asks you to confirm (in a second window after
the first-start one when it is the server's first start; **Cancel** is the
default;
it asks again if the server's command, arguments or variables change, if the
proxy changes, after Froglips restarts, or after the server is removed), local
servers are not started automatically at launch, and a local server that
was started before you turned the proxy on (or changed it) is stopped — start
it again to use it. While Froglips waits for you to save a proxy choice in
the Privacy & safety panel, local servers don't start and only remote servers at
`localhost`, `127.0.0.1` or `::1` are reached.

### Managing installed servers

The **Installed** tab lists every server with a colored status dot and a
`stdio` / `remote` badge. For each you can **Start** / **Stop** it, see its live
tool count + tool chips, and **Remove** it (two-click confirm). Removing a
server — from **Browse / add servers** or from Agent settings — stops it and deletes every
token or sign-in stored for it. A failed start shows its error inline, and if
a change can't be saved Froglips says so and leaves the list as it was.

In **Skills & Tools → Toolsets**, **Tools** (or **Review tools**) on a running server
shows each of its tools with its full description and argument schema, as the
agent receives them. Froglips remembers the list from the first connection.
If the server later describes its tools differently, its row shows **tool
list changed** and its tools are off — not offered to the agent and refused if
called — until you review the new list and click **Accept and turn on**.

Turning a server **off** (the switch on its row) also stops it, so its tools
disappear right away; turning it back on lets it start at the next launch or
when you click **Start**. Servers carried over from an older version start out
off — turn on the ones you still want.

> **Note.** In chat, MCP tools are confirmation-gated — a session "approve
> all" or a policy does not cover them. In a Flow, a card with **Auto-approve
> this agent's tool calls.** ticked runs them without asking, on manual and
> scheduled runs alike, once **Let it send requests to any site** is also
> ticked for it (see §7); without auto-approve, a run you start asks once
> before it begins, and a scheduled run refuses them.

## 8. About You

The **About You** profile tells the model who you are. Open it from the topbar
menu (☰ → 👤 About You).

- Fill in any of: name, what you do, location, a free-text "anything else", and
  how you want the AI to respond.
- Tick **Use my profile in chats** to enable it. Saving with any field filled
  in turns the profile on even if the box is unticked, so to stop using it,
  clear its fields and save.
- When enabled, the profile is formatted into a system-prompt block added to
  your chats with a model known to run on this Mac so responses fit you. A
  cloud model, or a model on another machine, gets it only if you switch that
  on in **Privacy & safety → Sharing with cloud models** (off by default); a
  model Froglips cannot place counts as a cloud model.
- **Workflows intentionally do NOT inject the profile.** Workflow agents are
  task-focused; some models were observed picking the profile's name as a
  literal filename when the workflow prompt also mentioned a file. Workflow
  cards rely on their own prompt for any user context.
- It is stored locally in `settings.json`, never filled in for you, and added
  only to what Froglips sends the model you are chatting with.

## 9. Per-conversation model parameters

Each conversation can carry its own model-parameter overrides. Click **⚙
Params** in the toolbar above the composer (in Simple mode it shows only while
a parameter is set) to set any of:

- **Temperature**, **top-p**, **max tokens**
- A conversation-specific **system prompt**

Every field is optional — leave one blank and that conversation uses the
backend default, exactly as before.

A small **context-usage meter** sits by the composer, showing how much of the
model's context window the current conversation is using so you can see when
you're approaching the limit.

### Auto-continue

When the meter crosses **~85%** of the model's context window on the Ollama,
MLX or Native backend, a banner appears above the composer:

> *Conversation is 85%+ full — auto-continuing in 5s.*  **[Continue now]**  **[Not yet]**

- The countdown runs only for a model on this Mac, once per conversation, and
  only after the conversation has grown while open. With a cloud model the
  banner names the provider and waits for you to click **Summarize with
  <provider>**, because the summary request sends the conversation there.
- After the 5-second countdown (or **Continue now**) Froglips asks the same
  model you are chatting with to summarize the prior turns, creates a fresh
  conversation titled **"Continued: <previous title>"**, seeds it with the
  summary once, as reference data rather than instructions (the previous
  conversation's settings, including its system prompt, carry over), and
  switches you to the new thread. Your next message lands in
  the new conversation with a clean context budget.
- **Not yet** dismisses the banner for the current conversation; it will
  re-arm the next time you open it fresh.
- The original conversation is untouched — older history stays in the
  previous thread and the sidebar shows both.

## 10. Organizing conversations

- **Auto-titling**: a new conversation is automatically titled from your first
  message, so the sidebar reads as real titles instead of a wall of
  "New chat".
- **Pin**: right-click a conversation row and choose **Pin**; pinned
  conversations sort to the top of the sidebar.
- **Tags**: choose **Edit tags…** in the same right-click menu to group related
  work.
- **Search**: the sidebar search field now searches **message content**, not
  just titles — so you can find a conversation by something said inside it.
- **Undo delete**: deleting a conversation shows a 5-second undo toast. Click
  **Undo** and the conversation and all its messages come back; ignore it and
  the delete finalizes.

## 11. Conversation export + per-message actions

- **Export**: the **Export ▾** button in the agent toolbar saves the current conversation as Markdown, in the file you choose: **Plain Markdown** (your messages and the replies, with timestamps and model tags) or **Detailed Markdown** (also each tool call with its arguments and the first 500 characters of its result).
- **Per-message actions**: hover any message — Copy (clipboard), Regenerate (on the last reply only: deletes your last message and that reply, then asks again), Edit (on your last message only: opens it in an editor; **Resend** deletes that message and everything after it, then sends the edited text).
- **Hidden characters in messages**: in code blocks and inline code, every invisible, text-direction or control character is shown as a marked label in its place (a code block's header also says how many it held), so the code reads in the order it would run. In the rest of a chat message or Roundtable turn, and in Compare columns, history search results and the plan checklist, the characters that change the order text is drawn in are shown as marks too, so the text reads in the order it is stored (a formula is drawn without them, also when a formula command builds one); other invisible characters there draw nothing. The Flow run panel, the run history and a card's test run mark every hidden character in card output and errors, and the quick prompt in its reply. So do the report a paused Flow shows with its question, Tool History and the audit log (tool calls and results), a Flow skill's description and steps, the list of recalled memories, the file a citation would open, the MCP tool review and MCP server error output. Copy and Download on a code block, the message Copy, the Roundtable transcript copy and the Copy buttons of the Flow run panel and the quick prompt leave all of these characters out, so what you paste reads in the order that was shown.
- **Reasoning disclosure**: reasoning models (DeepSeek-R1, Qwen3, gpt-oss, …) emit a chain-of-thought before their answer. Froglips splits that out of the prose: while the model is still thinking it streams into an expanded **Thinking…** disclosure; once the answer arrives the disclosure collapses to **Thought for a moment**, which you can re-open to read the reasoning.

### Find in a conversation (Cmd+F)

Press **Cmd+F** in an open conversation to bring up a find bar scoped to that
thread. Type a query and Froglips highlights every match across the *whole*
conversation — including earlier messages hidden behind "Show earlier messages"
— and shows a live `current / total` count. Use the next/prev arrows (or Enter /
Shift+Enter) to step through hits; Esc closes the bar.

## 12. Themes + keyboard shortcuts

- ☀/☾ in the top bar toggles **light/dark theme**. Persisted across restarts.
- **System theme**: alongside Light and Dark there is a **System** option that follows your macOS appearance and live-updates the moment the OS flips light↔dark — no relaunch. A fresh install defaults to System; an explicit Light/Dark choice pins that theme.
- **Sidebar collapse**: the collapse/expand button at the top left hides the sidebar to give the current view full width. The sidebar is shown again each time the app starts.
- **Resizable sidebars**: drag the grab handle on the left nav's outer edge to set its width, and the handle on a Templates rail's inner edge to set the rail's width. Both widths persist. The whole-app frame is a tight 4px perimeter.
- **Markdown rendering**: assistant messages render Markdown; in your own messages, code blocks and inline code are shown as code and other text stays as typed. Code blocks get syntax highlighting for 18 languages (JavaScript, TypeScript, Python, Rust, shell, Go, SQL and more).
- **Citation chips**: when the agent references a workspace file, the chip is clickable — Froglips shows the real file it points to (and the link it came through, if any), asks before it first opens each file, and opens it in VS Code or Cursor if installed, otherwise your text editor. A chip opens only when a workspace is set and its path is inside it (absolute and `..` paths are refused); the file the path really points to must be in the workspace, a temporary folder or a mounted volume, and only text and source files open.
- **Scroll behavior**: the chat sticks to the bottom while a reply streams, but if you scroll up to read, autoscroll pauses so you aren't yanked back down — it resumes when you return to the bottom.
- **Empty-chat landing**: a brand-new chat shows clickable example prompts instead of a blank surface; click one to drop it into the composer.
- **Reduced motion**: entrance animations are disabled when your system "reduce motion" setting is on.

### Keyboard shortcuts

Apart from Cmd+F, these do nothing while you are typing in a text field such
as the composer; click outside it first.

- **Cmd+N** — new chat
- **Cmd+L** — open **Browse & download models** (in Chat)
- **Cmd+K** — open the command palette (type "model" to reach the model picker)
- **Cmd+F** — find in the open conversation (see §11)
- **Cmd+,** — open settings
- **?** (no modifier, outside any text field) — toggle the **keyboard-shortcuts cheatsheet**, a small overlay listing the main shortcuts so they're discoverable without leaving the keyboard.

## 13. Voice input

Click the microphone icon next to the chat input. Speech is recognised by macOS (the first use asks for microphone and speech recognition access). Speak, then click again to stop. You can pause between sentences, and edits made while it listens are kept: only what you say afterwards is added. Recognized speech segments are joined with proper spacing.

When this Mac can recognise speech by itself, the audio stays on the Mac. Otherwise it goes to Apple's speech service, as with system dictation. macOS makes that connection itself, so it does not go through the proxy set in the Privacy & safety panel: while a proxy is set, Froglips asks before the first such dictation (a yes lasts until Froglips quits or the proxy changes), and while outbound connections are paused waiting for your proxy choice, dictation that needs Apple's service does not start. If a proxy is turned on or changed, or connections pause, while you dictate this way, dictation stops and says why.

## 14. File drag-drop

Drag files onto the message box. A picture is attached when the model can see pictures; a large one is made smaller first. PDFs and other files that are not text are not attached. A text file's text is added to your message inside a marked block, so the model (and the cloud provider, if you use one) receives the file's contents. Your message and the dropped files' text together are capped at 1 MiB; a file that would pass that is skipped.

## 15. Diagnostics, backup, and crash logs

Open the **Diagnostics** panel from the menu.

- **Crash log**: if Froglips ever panics, the crash is recorded to
  `~/.local-llm-app/crash.log`. The Diagnostics panel has a refreshable
  crash-log section showing recorded panics (or an empty state when there are
  none). Everything stays on disk — there is no telemetry.
- **Diagnostics bundle**: **Export diagnostics bundle** saves a single .zip
  (the newest part of the app log, the crash log, the in-app diagnostic log
  and a summary of non-sensitive settings) to attach to a bug report. The
  settings summary leaves out keys, tokens, your profile, contact lists, MCP
  arguments and environment, paths and URL paths; in the logs, credential-shaped
  text is masked, and other text, such as file paths, stays.
  Masking is pattern-based, so look through the bundle before attaching it
  to a public issue. The app version is shown in the Diagnostics header
  (next to the title), and a **Report an issue** link opens the GitHub tracker.
- **Data backup**: take an online backup of the conversation database. The
  backup is compacted, so text you already deleted is not carried into it, and
  the file is readable only by your account. A database a newer Froglips has
  upgraded cannot be opened by an older one (one opened by 0.14.38 cannot be
  opened by 0.14.37 or earlier), so if you may need to go back to an older
  version, back it up before updating.
- **Export / import**: export your conversations, messages, and memory to a
  versioned JSON file, and import one back. The export holds what you can see
  in each chat (hidden agent-run state is left out) and is readable only by
  your account. Import is **additive** — it merges into your existing data
  inside a transaction rather than overwriting it. Imported memories wait in
  the Memory panel's review queue until you approve them, and a system prompt
  that came with an imported conversation is held in that conversation's
  **Params** panel until you choose **Use as system prompt**. The panel shows
  any invisible characters in it as marks; they and any chat-template tokens
  are removed when you use it. A file is refused when one conversation's
  system prompt and system messages together pass the 1 MiB limit that
  conversation settings have. Imported conversations count as outside
  content: Auto memory holds facts from them for review, and a request to a
  site an imported message names asks first.
- **Deleting a conversation** also deletes its conversation-scoped memories and
  any archived copy of its messages.

Your data also self-protects: on startup Froglips integrity-checks the
database and, if it finds corruption, quarantines the bad file and starts
fresh instead of failing to launch.

## 16. Updates

Two ways to get a new version:

- **In-app**: Settings → Updates → **Check for updates**. Downloads, installs, relaunches. Installing stops the agent's running commands and background tasks and the MLX or llmpm model server, and none starts again until Froglips has restarted.
- **Manual**: download the DMG from the Releases page.

**Automatic update checks** run quietly in the background (about 90 seconds
after launch, then once a day while the app runs, and at most once every 6
hours) and surface a banner when a newer version is available —
they never install on their own. This is **on by default**; toggle **Auto-update
→ "Check for updates automatically in the background"** off in Settings to opt
out. The manual **Check for updates** button works regardless of the toggle.

Updates are minisign-signed; the public key is embedded in the app. A tampered build will fail verification and refuse to install.

## 17. Troubleshooting

**Model picker shows nothing**
Download a model first: run the setup wizard (☰ → **Re-run setup wizard**) or use the model dropdown → **⬇ Browse & download models…**. The dropdown lists the models you have installed or configured.

**Model fails to load**
First loads download weights from HuggingFace into `~/.cache/huggingface/hub`; a slow or interrupted download is the usual cause. Retry the load — completed shards are reused. Very large models may exceed available memory; try a smaller repo. Note: the native backend loads **standard** transformers checkpoints only — MLX-format repos (`mlx-community/*-4bit`, etc.) won't load natively; pick a plain safetensors repo (e.g. `Qwen/Qwen2.5-1.5B-Instruct`) or use the MLX backend for MLX models.

**MLX model "could not be started"**
The message under the model picker gives the reason. Froglips refuses MLX models that ship their own Python code, since that code would run on your Mac; pick another build of the model (most `mlx-community` repos need none). A model that is only partly downloaded is finished first, so the first Start can take a while.

**llmpm will not serve a model**
Froglips refuses llmpm models that ship their own Python code, or whose settings point at code outside the model folder, and adapters that load a base model from outside their folder, because llmpm would run that code on your Mac; pick a GGUF build of the full model instead. llmpm models are also served only while the macOS sandbox works; when it does not, the error says so. If the server stops while loading, the message shows the last lines llmpm printed. After quitting Froglips or stopping the server, press **Serve** again before chatting with the llmpm model.

**"Not sent to Ollama: …" or "Not sent: …" for a backend, MCP server, chat server or mail server on this Mac**
Before Froglips sends anything to Ollama, or to a custom backend, remote MCP server, Matrix or Mattermost server or IMAP or SMTP server (a local mail bridge, say) that connects to this Mac (by `localhost` or another loopback address, by one of this Mac's own network addresses, or by a name that leads to one), it checks the programs listening on that port and the one that takes a test connection there. The message names that program and why it was refused: nothing is listening (start the server, then try again), it runs inside a macOS sandbox, as programs started by agent commands do (if you did not start it, stop it with the `kill` command shown, then start the server again), it is not Ollama, it is in a folder agent commands can change (install it as an app in Applications, with Homebrew or in `~/.local/bin`), or no program of yours could be seen taking the connection (run the server under your own account; if it already runs that way, quit programs agent commands started). A server you built yourself in your home folder still gets chats without an API key or MCP sign-in; to use one with it, install it in one of those places. Chat and mail connectors always sign in, so their server on this Mac must be installed in one of those places.

**"This can only be done from the main Froglips window"**
Detached conversation windows can chat, run the agent and pick models, but MCP servers, API keys, backend and other settings, llmpm installs, model deletions and app updates are managed from the main window.

**"path is outside workspace root" errors**
An agent file tool was given a path outside the chosen workspace. Either choose a wider workspace (⚙ Agent settings in the agent toolbar → **Set…**) or move the file in. While the workspace is your whole home folder (none chosen, or home or a folder above it chosen), hidden folders in your home folder and `~/Library` are refused too; choose that folder as the workspace to work there.

**Build failure on DMG**
`hdiutil` sometimes leaves stale mounts. `npm run release` already force-detaches every mounted disk image before it bundles (and again before its one retry), so eject any disk image you are using before you run it. If the DMG step still fails, run the same command yourself:
```bash
hdiutil info | awk '/^\/dev\/disk/{print $1}' | xargs -I{} hdiutil detach {} -force
```
Then retry `npm run release`.
