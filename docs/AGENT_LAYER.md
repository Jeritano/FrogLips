# Agent Layer

Reference for the agent system — what tools exist, how they're sandboxed, how the loop runs, and how to add or modify presets.

## Backend support

The agent runner dispatches its LLM call by backend via `agent-chat.ts`
(**Ollama, MLX, Native, OpenRouter and custom OpenAI-compatible backends**).
In chat, the Agent button is off while a Native model is loaded; Flow cards can
run on Native.

- **Ollama** — NDJSON `/api/chat` with `tools` (the original path).
- **MLX** — OpenAI-compatible `/v1/chat/completions` with `tools`; `tool_calls`
  are parsed out of the streaming deltas.
- **Native** — `mistralrs-core` 0.8.1 exposes a real `tools`/`tool_choice` API
  and returns `tool_calls` in its stream, so the native chat command accepts
  tool definitions and tool-role messages, and the agent loop routes the native
  backend through a native agent-chat path, which Flow cards use.
- **OpenRouter and custom backends** — OpenAI-compatible chat with `tools`,
  sent through the Rust command `custom_chat_stream_tools`
  (`streamCustomAgentChat` in `custom-client.ts`).

All agent backends (OpenRouter and custom included) share **one chat config**
(`resolveAgentChatConfig`) so agent behaviour is consistent across them; per-conversation model
parameters (temperature / top-p / max-tokens) still override it, and a
conversation's own system prompt is sent as an extra system message.

## Lifecycle of a single agent turn

```
User: <prompt>
  ↓
ChatWindow.send()
  ↓
runAgentLoop({ model, backend, messages, workspaceRoot, preset, ... })
  ↓
buildSystemPrompt() — preset.systemPromptOverride OR default, plus env block
  ↓
LOOP (default 80 iterations; in chat the Agent turn limit setting sets it, 5–400):
  ↓
  context-manager budgets the message array against the model context
       (truncate oversized tool results, summarize oldest turns, keep system prompt)
  ↓
  agent-chat dispatch → Ollama /api/chat OR MLX /v1/chat/completions
       OR Native (in-process mistralrs tool-calling)
       OR OpenRouter / custom (custom_chat_stream_tools)
       { model, messages, tools, options: { temperature: 0.4 } }
       retry up to 2x on a 5xx or network error (0.5 s, then 1 s)
  ↓
  Receive { message: { content, tool_calls? }, prompt_eval_count, eval_count }
  ↓
  metrics += eval counts
  ↓
  IF no tool_calls → push assistant message, return final text. DONE.
     (a reply that only announces an action can first get up to 2 nudges
     to act, and the loop continues)
  ↓
  IF all current tool_call signatures repeat recent (window=3):
     inject `duplicate_call` hint → continue loop
  ↓
  Push assistant message with tool_calls
  ↓
  FOR each tool_call:
    parse args (JSON or object); a built-in tool keeps only the keys its
       schema declares, each brought to its declared type (dispatch.ts
       normalizeToolArgs, tool-args.ts), so the approval, the heading, the
       risk check and the handler read the same values; a list or object
       where text is declared → bad_arguments before any approval
    permission check (permissions.ts): allowlist (absent = all, [] = none),
       tools / MCP servers switched off, Computer Use switch, Flow-only tools
       → refused: tool_not_allowed | tool_disabled | computer_use_disabled
          | not_in_workflow
    IF dangerous or MCP:
       risk = classifyToolRisk (risk.ts; rule declared per tool, none → asks)
       project policy (approvals.ts): deny rules on every path the call
          writes or removes (tool-targets.ts) → policy_denied
       IF Full access is on (full-access.ts; read again for every call):
          fullAccessStop(name, args) → delete | message | money | screen |
             unknown → must ask, and the window says why; null → skip confirm
       ELSE IF a user-level policy or an advance approval covers it (routine
          command | all writes | run trust; normal risk only) → skip confirm
       ELSE IF it is a shell line that only reads in the workspace
          (agent_shell_reads_only) → skip confirm, run with read_only: the
          sandbox then allows no writes and no network
    IF it sends a request (egress.ts) after local/private/untrusted content,
       to a site the user did not name → must ask (or egress_blocked when
       nobody can answer)
    IF Computer Use → look up where it lands (computer-targets.ts): the app
       typing goes to, or the app behind Froglips that a click at each point
       reaches; a point where a Froglips window that does not step aside is
       the front one (for a drag, anywhere on its path), a Froglips question
       or listed macOS prompt on screen, or no app to type into →
       refused: computer_use
    IF asking → await requestConfirmation(name, args, risk,
                 { egress?, computerUse?, origin, signal })
              approvals queue one at a time and are answered by id; a
              stopped run withdraws its own (resolves "aborted")
              the window lists every argument in full (approval-view.ts:
              approvalView pairs the diff, never shortened, with the
              arguments it does not cover), drawn above every other layer,
              names hidden/bidi/control characters, says which run asked,
              and keeps Allow and every choice inactive briefly (input in
              that time restarts it) and Allow until every scrolling
              part has been scrolled to its end with wheel, touch, key or
              pointer input in the window (inner boxes grow, so the body is
              the one scroller; it opens at the top with Deny focused, and a
              scroll with no such input does not count)
              modal returns { approve, reason, remember, trustRun, allowHost }
              remember + routine command → remember that command form
    IF approved:
       executeTool(name, args, { permissions, egress }) — applies the same
          permission check and request rule again, then calls the Tauri command
       result wrapped as JSON string
    IF denied:
       push tool message with { ok: false, kind: "permission_denied" }
  ↓
  continue loop
```

## Context-window management

`context-manager.ts` runs before every model call. The message array is
budgeted against the active model's context size:

- The **system prompt is always kept** in full; it names the tools the run
  may call. The tool definitions go with every request in its `tools` field,
  which the budget does not trim.
- **Oversized tool results are truncated** in the sent copy of the
  conversation (the stored transcript is untouched).
- The **oldest turns collapse into a synthetic summary message** once the
  budget is exceeded. The summary keeps up to 200 characters of what the user
  typed in each message (not fenced or dropped-in content; a message holding
  pasted text is recorded by its size only) and records only the tool name
  and size of each tool result and the length of each model reply, never
  their text.

The budget is an estimate (about four characters per token), so this makes it
less likely, not impossible, that a long agent run overflows a small-context
model and loses the start of its prompt.

## Consecutive-error budget

Beyond the iteration cap, the runner tracks a **consecutive-tool-error
budget**. After 5 failed tool calls in a row, or 4 turns with no successful
call, the loop tells the model to stop retrying and report; if the run still
makes no progress, it ends with a message naming what it was stuck on instead
of burning every remaining iteration. A successful tool call resets the
counter.

## Tools

> **Tool output is data.** Every result of a tool that brings in local,
> private or untrusted content reaches the model inside
> `<untrusted-data id="…" source="tool:<name>">…</untrusted-data id="…">`, with
> a random id per result that stays the same for the rest of the run
> (`wire-messages.ts`). The chat-template role tokens listed in the security
> manifest (`injectionRoleTokens`) are made inert in all tool results and messages (a zero-width breaker
> after the first character), and in the ids, names and arguments of earlier
> tool calls; a tool call whose name is not text is dropped when it arrives. A plain-chat send that follows an agent turn
> re-sends that turn's tool results the same way (`wireHistory`). The body of
> a file dropped or picked into a message goes out the same way, in both
> modes, under its `--- file:` header, with `source="attached-file"`. The stored
> transcript keeps the original text,
> and file text the model copies back into an edit is restored before it is
> written. The system prompt's environment section, which presets cannot
> replace, tells the model that such blocks and screenshots are never
> instructions. The native injection scan still flags known phrases inside the
> body. All of this is advice to the model, not an enforced boundary: the
> approval and request rules are what stop an action.

Below, a tool that "requires user approval" is one in `DANGEROUS_TOOLS`: each
call goes to the approval window unless a session approval, the per-run option,
a user-level policy or a Flow card with auto-approve on covers it (see
*Authorization model*).

### `read_file(path, offset?, limit?)`

Read bytes from a file. Defaults: offset=0, limit=64 KiB.

Returns:
```json
{ "content": "...", "bytes_read": 1234, "total_bytes": 1234, "truncated": false }
```

Errors: `not_found`, `permission_denied`, `protected`, `outside_workspace`, `invalid_argument`.

### `list_dir(path)`

List a directory. Hard cap 500 entries.

Returns:
```json
{
  "entries": [{ "name": "foo.ts", "kind": "file", "size": 1234 }, ...],
  "truncated": false
}
```

### `search_files(path, pattern, glob?, regex?)`

Recursive line-grep. Default glob `*`. Skips the folders `.git`, `node_modules`, `target`, `dist`, `build`, `.venv`, `venv`, `__pycache__`, `.next`, `.cache` and every other folder whose name starts with `.`, and anything the read tools refuse or that lies outside the workspace. Files >2 MiB skipped. `context` (0-5) adds that many lines before and after each hit. Hard caps: 200 hits, 2000 files scanned. Set `regex: true` for Rust regex syntax; default is literal substring.

```json
{ "hits": [{"path": "...", "line": 42, "text": "..."}], "files_scanned": 187, "truncated_hits": false, "truncated_scan": false }
```

### `multi_edit(path, edits[])`

Apply N find-and-replace edits to one file atomically. Edits accumulate in memory, then one write (the same path as `write_file`, with an undo snapshot) lands the result. If any individual edit fails (old_string not found, ambiguous match without `replace_all`), the whole call errors out and the file is untouched. Cap: 100 edits per call. Requires user approval.

```json
[
  { "old_string": "foo", "new_string": "bar" },
  { "old_string": "spam", "new_string": "ham", "replace_all": true }
]
```

Returns `{ edits_applied, total_replacements, new_size }`.

### `git_status(path?)`

Runs `git status --short --branch` with `current_dir = path ?? workspace_root`. Returns `{stdout, stderr, exit_code, cwd, note?}`. 10 s timeout. Read-only — does not require user approval.

**How every git tool runs.** A repository is treated as untrusted input, because its config, attributes and hooks can name programs. No git tool (status, diff, log, show, branches, commit, and `diff_files`) runs any of them:

- Settings passed through `GIT_CONFIG_COUNT`/`KEY`/`VALUE` override every config file: no fsmonitor, hooks path `/dev/null`, every config-defined hook and every content filter (clean/smudge/process, by the names the repository defines, includes followed) switched off, signature programs and signature display off, editor/pager/askpass/ssh/credential helpers neutralised, no network protocols, no lazy fetch in partial clones, submodules reported by commit and never entered. Diffs use `--no-ext-diff --no-textconv`. Inherited `GIT_*` variables are dropped except author/committer identity and `GIT_CONFIG_GLOBAL`; system config is skipped.
- `safe.bareRepository=explicit`: a bare repository found by walking up (one can arrive inside an ordinary clone) is refused with git's own message. A `core.worktree` that points the repository at a different folder is refused, and so is a git folder (named by a `.git` file or link, or a `commondir` file) in a place the read tools may not read unless it is the work tree's own (a real `.git` folder, or the git folder of a linked worktree or submodule that points back to the work tree; never a link), or one that takes objects or refs from such a place through a link or an alternates file.
- The real git binary runs under its own Seatbelt profile: it may start no program but itself, has no network, and may write nothing — except, for `git_commit`, the repository's git directory. The shell cage's credential denies apply on top. Each layer blocks the known routes on its own.
- When results differ from the user's own git because a content filter (Git LFS, for example) was not run, `note` says so; files the filter manages can show as modified. `git_commit` likewise notes that the repository's hooks were not run.

### `git_diff(path?, staged?)`

Runs `git diff --no-color --no-ext-diff --no-textconv` (plus `--staged` when `staged: true`). Same return shape, timeout and restrictions as `git_status`. Changed files the read tools refuse (credential file names such as `.env*` or `.npmrc`, and protected folders) are left out of the diff by pathspec, and `note` names them. `git_show` does the same, and shows commits (or tags of commits) only, never a blob or tree by id.

### `file_exists(path)`

```json
{ "exists": true, "kind": "file", "size": 1234 }
```

Applies the same protected-path and workspace checks as `read_file`: for a path the read tools refuse, or one outside the workspace, it answers `exists: false` instead of an error, and so it does for a path under a folder that is missing, wherever that is. Only a spelling no file tool takes (empty, too long, a `..` part) is an error. The other file tools answer the same way for such places: a path the tools refuse, or outside the workspace, gets the same error whether or not anything is there (`read_file`, `list_dir`, `search_files`, `hash_file`, `diff_files`, `read_pdf`, the git tools' folder, `watch_path`, opening a file in the editor, and the write tools), so their answers do not tell which files and folders exist outside what the tools may read. A missing path says so only inside the workspace.

### `edit_file(path, old_string, new_string, replace_all?)`

Find-and-replace. `old_string` must appear exactly once, unless `replace_all: true`. Whole file must be UTF-8. Max size 1 MiB.

Returns:
```json
{ "replacements": 1, "new_size": 2456 }
```

Errors include `not_found` when `old_string` doesn't match, and `invalid_argument` when it matches multiple times without `replace_all`.

### `write_file(path, content)`

Create or overwrite a file. Missing folders on the way to it are made, each inside its already-opened parent. Max 1 MiB. Requires user approval. Returns `{ ok: true, path }` with the full path of the file. For every file tool, a path that starts with neither `/` nor `~` is taken from the workspace (your home folder when none is chosen). A path that is a symlink, or that goes through a symlinked folder inside the workspace, is refused with the real path, so the call that changes it names (and is judged and shown as) that place; the same holds for every tool that changes a file's text, `make_dir`, `git_commit`'s working folder and the destination of `copy_path`. Links above the workspace (`/tmp`, a workspace folder that is itself a link) still lead to it.

### `delete_path(path, recursive?)` / `move_path(from, to, overwrite?)`

Both act on the entry the path names. `delete_path` removes a folder that is not empty only with `recursive: true`, and refuses one holding more than 1000 entries in all. A symlink is deleted, moved or (as a `move_path` destination with `overwrite`) replaced as the link itself; what it points to is never touched. A folder or link whose path a protected entry would sit under is neither (see below). A symlinked folder on the way to the entry is refused, as for `write_file`. The entry is reached through its already-opened parent folder, so a link swapped in after the check is not followed.

`agent_undo` can bring back what they changed. A deleted file (up to 4 MiB) or folder is one undo entry: a folder is read before it is deleted (its subfolders, and files of up to 4 MiB each and 32 MiB in all, at most 1000 entries; `delete_path` refuses a larger folder) and undo recreates it where it was, only while nothing is at that place again, and removes what it made if a step fails. Folders and files that undo recreates come back with the permission bits they had, minus any setuid, setgid or sticky bit, whatever the app's umask; a file still there when its edit is undone keeps its own. A recursive delete that stops part way (a read-only subfolder, a locked file) records what it removed, and its error says so: undo writes back only what that delete removed, into the folder the delete left, and never changes what is still there; if another folder is at that place by then, the entry waits until it is moved away and then recreates the folder with what the delete removed. A folder holding a link or special file or more than those sizes, or one the write gates would not let undo write back (see Protected paths), is still deleted, and `delete_path`'s result says (`undo: false`, `undo_note`) that undo cannot bring it back. A move is one undo entry too: undo moves the same file, link or folder back (whatever its size, and only while nothing else is at the old place), then puts back a file of up to 4 MiB or an empty folder the move replaced; if that fails, the entry goes back where it was moved to. While undo holds what the move replaced, that copy is never thrown away: if the entry at the destination is no longer the one that was moved (it was deleted and brought back, or another tool rewrote it), the undo waits until it is moved away; once the moved entry is gone from the destination, undo puts back what it replaced there and the result's `note` says the entry itself was not moved back. When the move replaced something undo cannot hold (a larger file, a link or special file), `move_path`'s result says so in `undo_note`, and `copy_path` does the same for a replaced file over 4 MiB. An undo that cannot happen yet (something is in the way, the write gates refuse the place as it is now, a write fails) keeps its entry so it can be tried again; one that never can (a move whose entry is gone or no longer the moved one and that holds nothing it replaced, a parent folder changed) drops it. The approval for `agent_undo`, and the toolbar's Undo button, name the change it reverts (the path, and for a move where it goes back to), and only that change is reverted: if a newer change was recorded before the answer, nothing is undone. Undo runs off the window's main thread, and the toolbar shows the reason next to the Undo button when an undo does not happen, or what it could not do when it was done in part.

### `apply_patch(patch)`

Multi-file unified diff. Every section is checked and applied in memory first, and nothing is written unless all of them apply; if a write then fails part way, the files written before it stay changed (each has its own undo entry). A `--- /dev/null` section only creates a new file: it is refused when the file already exists, and the write itself fails if the file appears after the check. Two sections that name one file, in any spelling macOS treats as the same name, are refused before anything is written. A `---`/`+++` header holding a control character other than tab, a line or paragraph separator, or a format or default-ignorable character is refused (a dry run reports it as failing too), and the renderer's risk check then treats the call as touching unknown files. Joiners and presentation selectors (ZWNJ, ZWJ, U+FE0E/U+FE0F, as in Persian words and emoji) are accepted where they attach to a visible character, and the approval window marks each one: a selector must follow a visible character, a joiner must sit between two (a selector may stand before it). White space, `/`, `.` and other invisible characters do not count as visible: a joiner or selector at the start of a name or right after a separator is refused, and so is a joiner right before one. Both sides read headers the same way (`patch-headers.ts`, `fs.rs`; pinned by `src-tauri/patch-header-fixture.json`).

### `run_shell(command, opts?, op_id?)`

Execute via `sh -c`; the command may be up to 16 KiB. The agent tool passes `cwd`, `timeout_secs` and `asked`; the native command also takes `env`, a list of `[key, value]` tuples (keys can't contain `=` or `\0`), which the agent tool does not set. `cwd` is validated as readable. If no cwd is given, runs from the workspace root, or from your home folder when none is set. Timeout 30 s by default (`timeout_secs`, at most 600), output capped at 32 KiB stdout + 32 KiB stderr.

Returns:
```json
{
  "stdout": "...",
  "stderr": "...",
  "exit_code": 0,
  "duration_ms": 245,
  "timed_out": false
}
```

Plain reading commands nobody was asked about in the dialog are kept from the protected and credential files the read tools refuse; how far outside the workspace they read is set out below. Like the rest of the sandbox, these read rules lower the risk rather than remove it. A single plain command run by a program that only reads, lists or compares files (`cat`, `head`, `tail`, `less`, `grep`, `rg`, `diff`, `sort`, `ls`, `find`, `wc` and the like, wherever they are installed) runs with extra Seatbelt rules: it may read only inside the workspace (plus the system folders programs load from, the active developer folder and what `xcrun` reads to start a developer tool such as `strings`, the program file itself, also in a hidden home folder such as `~/.cargo/bin`, its own temporary folder and the ignore files of the folders above the workspace), so a link inside the workspace that leads elsewhere, also one followed while walking folders (`find -L`, `ls -L`, `grep -S`, `rg -L`), is refused where it leads; and it may not read what is in a protected row (also the rows the sandbox otherwise leaves to builds, such as `~/.gitconfig`, `~/.npmrc`, `~/.m2/settings.xml`, `~/.gradle/gradle.properties`, `~/.yarnrc.yml` and `/etc`), a file with a credential name (`.env*`, `.npmrc`, …; a folder with such a name still lists), or the home settings area unless the workspace is chosen there. A file named on the line is refused the same way, and the error output then says why: naming the path in a command the user approves reads it. A command the user approved in the dialog (not a routine, remembered, trusted-run or unattended approval; a background task and a Flow card's verify command count the same way) gets the same rules and also reads the paths it names itself, as they look in the dialog (each word, an `--option=value`, a value attached to a short option such as `-iFILE`): a named file even when the read tools refuse it (`cat .env`, `cat /etc/hosts`, `cat ~/.zshrc` and the file it links to elsewhere), a named folder outside the workspace with what is in it apart from protected and credential files, and a named folder that holds the workspace (`..`, `/`) only as a listing; a path reached through a link inside the workspace is never named this way, so what such a link leads to stays refused also while walking folders (`rg -L`, `grep -S`, `find -L`). The sandbox itself still applies. `rg` cannot open the user's git config files under these rules, so the app hands it a copy of the global ignore file they name (`core.excludesFile`, else `~/.config/git/ignore`) and of the file `RIPGREP_CONFIG_PATH` names, in the command's own temporary folder, and a search skips what the user's own `rg` skips. The rules come from the same manifest rows as the file tools, and the kernel compares names as the file system does, so a case or Unicode variant of a name is refused too. A reading git command nobody was asked about runs with the same file rules (one the user approved is left to the checks below), except that git's own config files stay readable, the settings area is left to the pathspecs below, and its reads are not held to the workspace; a file it names (`--no-index`, `blame --contents`, `-L`) must be one the read tools may read. `git diff`, `git show` and `git log` get pathspecs that leave such files out, compared without regard to case, and in a work tree that holds the user's git config file each refused tracked file is also left out by the exact spelling the index has; while the workspace is the whole home folder, the settings area is left out as well. A git line that would show one anyway is refused (a file object by id, through a set of refs or the index, `HEAD:.env`, `blame` or `-L` of one, `--full-diff`, `--follow` with diffs, files or folders compared outside a repository, `git status --verbose` while such a file has changes, since that ignores pathspecs); once the user approved the line in the dialog, a file it names itself is shown, a link to one is not. Two file objects are compared as typed. A reading git command in a repository whose `core.worktree` points at a different folder is refused, as the git tools refuse it, and so is one whose git folder (named by a `.git` file or link or a `commondir` file, also a bare one) is in a place the read tools may not read, unless it is the work tree's own (`<work tree>/.git` as a real folder, a linked worktree's git folder that names its `.git` file back, a submodule's whose `core.worktree` names it; a `.git` link never is), or that takes objects or refs from such a place through a link or an alternates file; and a merge program the repository defines does not run when a merge is redone to show it (`--remerge-diff`, or `-m` with `log.diffMerges`); `--remerge-diff` and `--diff-merges` are never routine. `rg`, recursive `grep` and `diff` skip credential files by name, with those rules after the command's own options so none of them can bring the files back, and `diff` compares links as links. A path handed to a reading program or `cp` through a link inside the workspace is refused when the link leads to a protected file or out of the workspace: the user saw only the link's name. Every word of the line counts, a search pattern and what follows a short option's letter (`-iFILE`) too, since which word a program takes as a file cannot be told from the line; only a link that is a word's last component and that `ls` (to a file, or with `-d` among the options before its first operand) or `find` (to a file, or without following links) or `stat` shows as an entry is allowed. The error names where it leads, so the command can be asked again with that path, which the user is then asked about. `find -L`/`-H`/`-follow` and `ls -L` are not routine.

If `op_id` is provided, the frontend can call `agent_cancel_shell(op_id)` to abort. `cancelActiveShell()` is wired into the chat abort button so a single user "stop" also cancels the in-flight shell command and kills its process group.

**Stop returns control from every in-flight tool, not just shell.** The agent loop wraps each tool call in `abortableToolResult`, which races it against the run's `AbortSignal` — a user Stop returns control to the loop immediately instead of blocking on the tool's own timeout (`http_request`, `web_fetch`, `browser_*`). A tool that supports active backend cancellation can additionally terminate its op via `opts.signal` so the backend work actually stops rather than running to completion in the background. After an aborted tool the loop pairs an `aborted` tool result and ends, so the assistant `tool_calls` message is never left unpaired. Without a Stop, `executeTool` still bounds every call at `TOOL_CALL_CEILING_MS` (15 min, above every native tool limit; the clock starts after any outbound-request question the user is answering). A call whose reply never arrives then comes back as `{ok: false, kind: "timeout"}` and the run continues. A saved-skill replay (`workflow_invoke_skill`) is not bounded as a whole; each of its steps is.

### `read_pdf(path, limit?)`

Text-extract a PDF via `pdf-extract` in a short-lived child process of the app with limits on memory, CPU time, wall-clock time (30 s) and output, so a malformed or decompression-bomb PDF ends as a tool error instead of taking the app down. Files over 32 MiB are refused. Default output cap = `MAX_READ_BYTES` (64 KiB). Returns `{content, bytes_read, total_bytes, truncated}`.

### Git extras (v0.8+)

#### `git_log(path?, limit?)`
`git log --oneline --decorate -n <limit>` (default 20, max 200). Read-only.

#### `git_show(reference, path?)`
`git show --no-color --format=medium <ref> --`. `reference` must match `[A-Za-z0-9._/-]+`, be at most 128 characters and not start with `-` (argv-injection guard), and must name a commit (or a tag of one). Read-only.

#### `git_branches(path?)`
`git branch -a --no-color` — local + remote branches.

#### `git_commit(message, path?)`
Commits already-staged changes. Does NOT stage files itself — use `run_shell "git add …"` first. Message length capped at 8 KiB. Requires user approval (in `DANGEROUS_TOOLS`). Hooks are not run. With nothing staged it returns the status and exit code 1 without committing. When `commit.gpgSign` is on, it refuses and leaves the commit to the user, since signing needs an outside program. Output is fenced like the read tools.

### Web tools (v0.8+)

All share one address check (`net::host_allowed` / `net::ip_allowed`; MCP servers and custom backends use the same check but may also reach loopback and the local network). For the web tools, loopback, RFC1918 private, carrier-grade NAT, link-local (incl. `169.254.169.254` metadata), reserved ranges, single-label names and local suffixes such as `.local` / `.internal` / `.lan` are rejected, including IPv4 addresses carried in IPv6 forms (mapped, compatible, NAT64, 6to4) or written in notations only resolvers read (`127.1`, `0x7f.1`). Redirects are followed manually; each hop is checked again and the connection is **pinned to that hop's validated IP set**, closing the DNS-rebinding TOCTOU. Headers and body supplied by the model are only sent again to the same origin (scheme, host and port; http to https on the same host also counts). Once the run holds content, `web_fetch`, `http_request` and `call_api` pass `stay_on_host`: a redirect to another host is not followed, and the result carries `redirect_to` so a request to that address goes through the egress check like any other. `browser_navigate`, `browser_click` and `browser_fill` pass the same flag: the browser session pauses every document load (CDP `Fetch`) and fails a main-frame load to another site before it is sent, whether it comes from a redirect, a refresh, a script or a click, and reports the address as `redirect_to`. The `Host:` header is also blocked from being overridden on `http_request` to prevent SNI-based bypasses.

With a proxy that looks names up (`socks5h://`, `http://`, `https://` in the Privacy & safety panel), nothing is looked up on this Mac and address literals are still checked. Such a proxy is used by the web tools only if it is Tor (recognised automatically) or the user confirmed in the Privacy & safety panel that it cannot reach the local network; otherwise the tool fails with a message saying so. The sign-in of a remote MCP server follows the same rule for metadata at a site other than the server's own. With plain `socks5://` names are looked up and checked here, then pinned.

The browser tool (Cargo feature `browser-automation`, on in release builds; it needs Chrome or Chromium on the Mac) applies the same rules to everything Chrome loads. Chrome checks HTTPS certificates (a page whose certificate does not verify fails to load), keeps its profile in `browser-profile` inside the app's state folder, which shell and code children cannot read or write, and listens for DevTools only on `127.0.0.1:41923`, a port closed to those children from the app's start, so also to one started before Chrome. Chrome is not started while another program holds that address. Chrome is started with a SOCKS relay inside the app as its only proxy, loopback included, and with no name lookups of its own. The relay checks each connection (public address, web port, the proxy rules above) and connects to the checked address or through the configured proxy. An `https://` proxy cannot carry these connections, so the browser tool refuses to start with one.

**Web apps on this Mac.** `web_fetch` and `browser_navigate` may open `http(s)://localhost`, `127.0.0.1` or `[::1]` when a person allows that call (`personOnlyReason` in `person-only.ts`; `local_app` is bound into the approval token). `local_app_port` checks the exact host names and refuses the model servers' ports and the ports `http_request` refuses (ssh, databases and the like). The connection goes straight to loopback, never through the proxy. `web_fetch` follows redirects within the same origin only; any other comes back as `redirect_to`. For the browser, the relay opens that one port, the session is held to this Mac, and Chrome is started again before a page elsewhere is opened, so no public page is opened in a Chrome that can reach the app (public content the app's own page embeds can reach that port, as in any browser). A page that calls another port on this Mac (a separate API server, for example) sees those calls fail. A local page counts as local content for the egress rule. `http_request` and `call_api` keep to public hosts.

Once a run holds local, private or untrusted content (files, search results, the clipboard, memories, documents, screenshots, MCP or web results), a request from `web_fetch`, `web_search`, `http_request`, `call_api` or browser navigation to a site the user did not name asks first and shows the full address (`egress.ts`); a `data:` or other non-web address counts as an unknown site. The user can allow that site for the rest of the run. Typing and clicking in the browser tool (`browser_fill`, `browser_click`) count as a request to the site of the open page, which the approval shows (`browser-page.ts`); a page of a web app on this Mac counts as no request. Content in the prompt counts from the start: pasted text (`pasted-text.ts` records text pasted or dropped into any text box except password fields, for the app session; a Flow card's saved prompt is judged without that record), dropped files, fenced data, imported skill text (the list of loadable skills only when the run may call `load_claude_skill`), MCP tool definitions, recalled memories and the profile block. Only text the user typed names a site, and only in the latest user message or in an earlier run of the same conversation this app session; fenced tool output, dropped files, pasted text (except a single link or host pasted on its own, with nothing else in the paste), code blocks and quotes do not. Each dropped or picked file is inserted as `--- file: <name> [<id>] ---` … `--- end file [<id>] ---` with a random id; `outside-text.ts` splits a message in one pass and ends a block only at the closer with its id, and a message whose file or data markers do not pair up names no site. When a message is sent, `captureProvenance` stores with it whether it held pasted text and which of its sites came from pasted or attached text (`messages.provenance`); regenerate, retry, edit, resume and steering messages are judged by that record, and a stored message without one names no site. A named site is free only while the run holds nothing but outside content. Once it holds local or private content, a request to a named site asks (or is refused with nobody to ask), except a `web_fetch` or browser visit to the exact address the user typed or to the site's bare front page (https on the default port, or an origin the user typed). `contentOriginsOf` counts the output of tools that can reach this Mac (`run_shell`, `run_code`, `applescript_run`, MCP tools, subagents, workflow and skill tools, unknown tools) as local as well as outside content, and a `call_api` answer (fetched with the saved key) as private as well as outside content; `openEgressState` maps each earlier tool row through it, and counts pasted text, dropped files, attached pictures, fenced data and earlier answers with no record from this app session as local too. A front page written with an empty `?` or `#`, or with a trailing dot on the host, does not count as the bare front page. The address of `web_fetch`, `http_request` and browser navigation is brought to its WHATWG form (`canonicalWebUrl`) before anything judges it, and that form is what is sent; the native side refuses an http(s) address that its own parser would write differently (`agent::web::agent_url`), so a path two parsers read differently can never be checked as one page and fetched as another. A link or host pasted on its own names its site only when pasted into a chat box (`data-chat-composer`: the composer, the edit box and the steering box), and only for a message that holds that link more times than the pasted text in it does; a link with a user name or password, or a host that does not fit DNS label limits, is never a lone link. Line breaks (CR, CRLF, U+2028, U+2029) are read as LF before a paste is recorded and before a message is matched, and a paste is also recorded with its line breaks removed, as a one-line box would show it. Auto memory (`auto-memory-trust.ts`) and the collapsed-turn digest treat pasted text as outside content by the same record. With nobody to answer (Flow cards, remote messages) the request is refused with `kind: "egress_blocked"`, unless the run's `egressPolicy` is `allow` or lists the host. Subagents share the parent's record. `web_fetch`, `web_search`, `http_request` and `call_api` reach the native side with a token bound to the exact request; the tool layer mints it just before sending, so it ties what is sent to what was checked but is not an approval of its own.

#### `web_fetch(url)`
GET only. 15 s timeout, 1 MiB response cap. HTML (by Content-Type) is converted to text by `html2text` in a short-lived child process with memory, CPU and time limits; a page it cannot handle comes back with its tags stripped instead. Returns `{url, status, content, bytes, truncated}`.

#### `web_search(query, n?)`
DuckDuckGo HTML endpoint scrape — no API key. Default `n=5`, max 20. Returns `{query, hits: [{title, url, snippet}]}`.

#### `http_request(method, url, headers?, body?, timeout_secs?)`
Generic HTTP. Methods: `GET | POST | PUT | PATCH | DELETE | HEAD`; any other method is refused. Body capped at 1 MiB. `timeout_secs` defaults to 15 and is capped at 60. Same SSRF guard; headers such as `Host`, `Authorization` and `Cookie` from the model are refused. **Requires user approval** (in `DANGEROUS_TOOLS`). `GET`, `HEAD` and a `POST` without a body are normal risk; a call carrying a body is at least **privileged**, and `PUT`/`PATCH`/`DELETE` are destructive, so session approvals and the per-run option never cover them. `call_api` follows the same rule with the saved key always counted as authorization. Returns `{status, headers, body, bytes, truncated}`, plus `redirect_to` when a redirect to another host was not followed.

### macOS automation (v0.8+)

#### `screenshot(out_path?)`
`screencapture -x -t png`. The image is taken in a new folder inside the app's own state folder (`~/.local-llm-app/staging`), which sandboxed commands can neither read nor write, read back once as a regular file (a link is not followed, and anything that is not a PNG image is refused) and the folder removed. With `out_path` it is then written to the checked path the way file tools write (symlinks refused, undo snapshot). Without `out_path` it is kept for an hour in `~/.local-llm-app/screenshots`, which sandboxed commands and the file tools cannot read either, so the agent can name the file but cannot open it; the result carries a `note` saying so. Returns `{path, bytes, note?}`.

#### `clipboard_get()` / `clipboard_set(text)`
`pbpaste` / `pbcopy`. Get truncates at `MAX_READ_BYTES` (64 KiB). Both need approval: get because the clipboard often holds secrets, set because it replaces what the user copied. Get refuses content that the app which copied it marked as concealed or transient (the markers password managers set).

#### `kill_process(pid, signal?)`

Sends one signal to one of the user's processes: TERM (the default), KILL, INT, HUP or QUIT, with or without `SIG`. Any other value is refused, not replaced. USR1 and USR2 go only to a program the agent started (a command or background task in the sandbox), because a running Node opens its debugger on USR1. Before anyone is asked, `agent_kill_target` looks the process up and refuses pid 1 and below, a process that is not the user's, Froglips itself, its model and MCP servers, the browser tool's Chrome and what they started; the approval then shows the exact signal, the process's name and id, its program file and its command line (which the process can have written itself). The approval token binds the id, the signal and the time the process started, and all of it is checked again right before the signal is sent, so a later process with the same id is not signalled. Always asks, except with Full access on.

#### `open_app(name)`
Name validated against `^[A-Za-z0-9 ._-]+$`, then looked up through LaunchServices (`NSWorkspace`) to the bundle it names, with links followed. That bundle starts by its path (`open -a <path>`), and only when it is in a place the shell sandbox may not write (`cage_blocks_write`: the system's folders, `/Applications`, `~/Applications`, Homebrew's prefix and the other protected rows), which reduces the risk that a command the agent ran planted or changed it; otherwise the error names where it is. The approval window looks the bundle up first (`agent_resolve_app`, which starts nothing) and shows its path and first signing authority before Allow works, so check both before you allow it; the result gives the path started. Showing a document (citations, search hits) follows the same rule: Preview by its id for a PDF, the user's plain-text editor otherwise. Privileged: an app runs its own code outside the sandbox, so every call asks, and no per-run trust, approve-all or policy entry covers it (a Flow card with auto-approve on runs it without asking, like its other tools).

#### `open_result(path? | url?)`
Shows the user something the agent finished. `path` goes through the read checks and must be its own real path (no link on the way); its type picks the app: `html`/`htm`/`svg` the default browser, pictures and PDF Preview, sound and video QuickTime Player, text and source files the plain-text editor. Folders, programs and every other type are selected in Finder (`open -R`), not opened. `url` takes a web app on this Mac under the rules above, and must answer before it is opened. The app is started by its bundle path, as for `open_app`. Requires a person's approval on every call (`outlivesRun`); bound to the path or address. Returns `opened` and `with`.

#### `show_notification(title, body)`
`osascript -e 'display notification …'` with a fixed script; the title and body reach it as environment variables, never as script text. Each is capped at 2048 bytes, and NUL is refused. Requires user approval (in `DANGEROUS_TOOLS`, normal risk).

#### `applescript_run(script)` (v0.9+)
Generic AppleScript execution. Script size capped at 16 KiB, 30 s timeout. **High-power** — can drive any scriptable macOS app. Dangerous (in `DANGEROUS_TOOLS` / `WRITE_TOOLS`). Returns same shape as `run_shell`.

### Computer Use (v0.14.10+)

Gated, vision-driven desktop control via CoreGraphics `CGEvent` (`src-tauri/src/agent/computer.rs`, macOS-only). The model perceives with `cu_screenshot` and acts in that image's **pixel coordinate space** (origin top-left); the driver maps image pixels → global display points using the captured geometry. The whole family is **OFF by default** — see *Authorization model* and `SECURITY.md` for the four gates. Every `cu_*` tool except `cu_cursor_position` is in `DANGEROUS_TOOLS` and `verify_bound`s a payload-bound approval token.

#### `cu_screenshot()`
`screencapture -x -t png` then `sips -Z 1568` downscale, in a new folder inside the app's own state folder (`~/.local-llm-app/staging`), which sandboxed commands can neither read nor write and which is removed straight after the image is read; returns `{ok, path, bytes, img_w, img_h, point_w, point_h, image_b64, mime}` with `path` left empty. The base64 PNG is stripped from the tool body and re-attached as a synthetic **user** image message after the turn's tool loop (tool-role images are rejected by OpenAI-compatible backends), so vision models actually see the screen. Records the image→point geometry used by every subsequent action.

#### `cu_click(x, y, button?, count?)`
Click at image-pixel `(x, y)`. `button`: `left` (default) | `right` | `middle`. `count`: 1 or 2 (double-click; sets `kCGMouseEventClickState`).

Pointer actions (`cu_click`, `cu_move`, `cu_scroll`, `cu_drag` along its whole path) are posted after Froglips has stepped aside for the app behind it (`give_way`, below). They are refused when a Froglips window is still the front one at a point; when the point a click, move or scroll lands at, or a drag's press or release point, is an element macOS accessibility reports as Froglips', or lies on the menu bar's app menus while Froglips itself is still the active app (a `kCGMainMenuWindowLevel` window, whose menus are the front app's; a status icon listed as another app's `kCGStatusWindowLevel` window, or reported by accessibility as another app's `AXMenuExtra`, is not refused for this); when the window list cannot be read; while one of Froglips' own native consent questions, or its picker for a folder commands may write to, is showing; and while a window of one of the macOS prompt processes in `CONSENT_AGENTS` (`agent/computer.rs`) is drawn anywhere on screen: UserNotificationCenter, AuthorizationPromptService, SecurityAgent, coreautha, universalAccessAuthWarn, CoreLocationAgent, CoreServicesUIAgent, NetAuthAgent, IOUIAgent, BluetoothUIServer, OBEXAgent, WiFiAgent and Captive Network Assistant, matched by bundle id or process name. Prompts drawn by other processes (Notification Center's notification-permission alerts among them) are not detected. Before asking, the runner looks up the app a click at each point reaches once Froglips has stepped aside (`agent_cu_point_owners`: the app macOS accessibility reports under the point, else the front drawn window there, passing over Froglips' ordinary windows, transparent windows, the cursor and the display shield; on the menu bar, "the menu bar of" the app behind Froglips) and the approval names it; for a drag the lookup checks the same path the driver moves through and names its two ends. The driver checks again when it posts.

#### `cu_move(x, y)` / `cu_drag(x1, y1, x2, y2)`
Move the cursor (hover, no click) / press-drag-release with interpolated intermediate events.

#### `cu_scroll(x, y, dx, dy)`
Line-unit scroll at `(x, y)` (cursor is moved there first). `dy > 0` scrolls up.

#### `cu_type(text)` / `cu_key(keys)`
Type Unicode text (chunked through `CGEventKeyboardSetUnicodeString`) / press a key or shortcut, e.g. `cmd+c`, `cmd+shift+t`, `Return`, `Escape`, arrows, `f1`–`f12`. A shortcut's modifiers are pressed and released as keys of their own, so none stays held for the next action. Refused when no other app has a window on screen to type into.

Before asking, the runner looks up the app input goes to (`agent_cu_input_target`: the front normal window not owned by Froglips) and the approval names it. Its pid is bound into the approval token with the text, and the events are posted to that process only (`CGEventPostToPid`) after it is brought to the front; input aimed at Froglips' own process or one of the `CONSENT_AGENTS` prompt processes, at an app that has quit or one that cannot be brought forward, and any input while a consent question or one of those prompts is showing (as for pointer actions, checked again once the app is in front) is refused. System-wide shortcuts therefore do not fire.

#### `cu_cursor_position()`
Read-only cursor location in display points and (when a screenshot exists) image pixels. Not dangerous; no approval.

The input actions (`cu_move`, `cu_click`, `cu_drag`, `cu_scroll`, `cu_type`, `cu_key`) check macOS Accessibility (`AXIsProcessTrusted`) and **fail closed** with guidance if it isn't granted, rather than silently posting an event the OS drops. `cu_screenshot` needs Screen Recording instead (`CGPreflightScreenCaptureAccess`), and `cu_cursor_position` needs neither. Before a screenshot or an input action, an active Froglips activates the app whose window is right behind its own (`give_way`), because approving the step put Froglips in front.

### Code intelligence (v0.9+)

#### `find_definition(symbol, path?)`
Heuristic regex across the workspace for common definition patterns: `fn|def|function|class|struct|enum|trait|interface|type|const|let|var|pub <kind>`. Symbol restricted to `[A-Za-z0-9_]+`. Defaults `path` to workspace root. Returns a `SearchResult`.

#### `find_references(symbol, path?)`
Word-boundary regex search for the symbol. Returns a `SearchResult`.

#### `format_code(path)`
Formats one file with the formatter for its extension: `prettier` (ts/tsx/js/jsx/json/css/html/md/yaml/yml), `rustfmt` (rs), `black` (py), `gofmt` (go), `swift-format` (swift), found on `PATH`. 30 s timeout. Returns `{formatter, stdout, stderr, exit_code, duration_ms}`.

Formatting never runs project code. The formatter reads the file's text on stdin, from a file with no name, in a folder that mirrors the file's place in the project and holds only settings copied as data (`.prettierrc`/JSON/YAML or a `prettier` key in `package.json`, `.editorconfig`, `rustfmt.toml`, `pyproject.toml`, `.swift-format`). That folder is inside the app's data folder (`~/Library/Application Support/com.joseph.froglips/staging`), which sandboxed commands can read but not write, so no other command can change what the formatter is given. It runs under Seatbelt with no network and no writes outside a scratch folder in the temporary folder, which the app never reads back. A Prettier setup that needs project code — a `.js`/`.ts`/`.mjs`/`.cjs` config, `plugins`, a shared config named by string, a custom `parser` — is refused with a message naming it (run prettier through `run_shell` instead). The result is written back only on exit 0 and when it changed, through the same path as `edit_file`, so it can be undone.

### Background tasks (v0.9+)

Fire-and-forget shell tasks. State lives in a Mutex-guarded `HashMap<id, TaskEntry>` w/ max 32 concurrent.

#### `task_create(command, cwd?, use_ollama?, use_mac?)`
Spawns a tokio task wrapping `run_shell` with `op_id = task_id`, in the same sandbox. A task a person approved in the dialog has no time limit: it runs until its command ends or is cancelled. Any other (approved automatically, or started by a Flow or remote run) is stopped after 10 minutes, the longest a command may run, with a note saying why; one that a Flow or remote run (or a helper of one) started is also cancelled when that whole run ends, fails or is stopped (`agent-loop/run-tasks.ts`; the cards of a Flow share one record, so a server the first card starts is there for the next). Every task stops when the app quits. Output past the cap is read and dropped, so a server that keeps printing keeps running; `task_status` shows the captured output once the task ends. As for `run_shell`, the command counts as approved in the dialog (`asked`, bound into the approval token) only when a person allowed it there. Returns the `TaskInfo` immediately (status = `pending` or `running`). Internal cancellation oneshot is forwarded to `cancel_shell`, so the command and everything it started are stopped. `use_ollama` as for `run_shell`.

#### `task_status(id)`
Returns the current `TaskInfo` snapshot. Output is part of it once the task has ended.

#### `task_list()`
All session tasks.

#### `task_cancel(id)`
Idempotent on terminal states (`done` / `failed` / `cancelled`).

#### Pruning (automatic — not a tool or command)
Each `task_create` first drops tasks that finished 30 minutes or more ago.

### Control flow (v0.9+)

#### `ask_user(question, hint?)`
Pauses the agent and shows the question in the window whose run asked it (`AskUserHost`, one per window; nothing is broadcast). The dialog has its own look, names the run that asked, and keeps a fixed notice that the model wrote the question and that passwords, API keys and codes do not belong in it. Questions queue oldest first; Send is inactive for a moment and for an empty answer, and an answer that looks like a key, token or one-time code needs a second click. Question 4 KiB, hint 512 bytes, answer 16 KiB at most; ten questions per run. 10 min timeout. Returns `{ok: true, answer}`, `{ok: false, kind: "declined"}` when the user chose not to answer, or `kind: "aborted"` when the run stopped (the dialog closes at once). The run's resume checkpoint stores an answer that looks like a key, token or code masked, both in the answer itself and wherever a later call, its arguments, a result or a later answer in the run repeats it, also escaped, URL-encoded by any common encoder, quoted for a shell or SQL, in hex or in base64 (as in a Basic auth header); while such an answer is held, Authorization, Cookie and API-key header values in the run are masked whole, also as `["name", "value"]` pairs. The agent audit log masks the same answers in the arguments it records. Host names and ordinary words in a longer answer stay as written, a code typed as "123-456" is also masked as "123456", and a numeric code is masked only where it stands alone (other numbers in a JSON result keep their exact text); the real answer stays in that window's memory, so a resume in the same session gets it back and one after a restart sees it was withheld.

Once a run holds an answer, every outbound request (`web_fetch`, `web_search`, `http_request`, `call_api`, browser navigation) asks first, even to a site the user named, and a site allowed for the run before the answer asks again. Hosts the run's owner allowed in advance in its `egressPolicy` (any site, or the hosts a Flow card's own prompt names) stay allowed.

Implementation: the frontend picks the id (`ask-` + 16 hex), `ask_user::prepare(id, …)` registers a oneshot sender, and `agent_ask_user` awaits it. `agent_ask_user_reply(id, answer)` answers and errors once the question is no longer waiting; `agent_ask_user_cancel(id)` declines, and does nothing for a question no longer waiting.

#### `spawn_subagent(prompt, preset?)`
Recursive `runAgentLoop` in an isolated context. Caps at `MAX_SUBAGENT_DEPTH = 3` to prevent runaway recursion. **Classified as a confirmation-gated tool** (in `DANGEROUS_TOOLS`, normal risk) — spawning a subagent asks first unless the per-run option, a user-level policy or a Flow card with auto-approve on covers it.

Inherits parent's:
- `model` / `backend`
- `workspaceRoot`
- `requestConfirmation`
- `signal`, through a helper signal that also fires when the parent run ends, so an async subagent stops with the run that started it (only that run can list or join it)

Also inherits the parent's limits: `disabledTools`, `mcpServerConfigs`, `projectPolicy`, `egressPolicy` and the shared request record (`egressState`). Computer Use is not passed down.

Does **not** inherit the parent's blanket approvals — `approveAllShell` / `approveAllWrite` / `approvedShellPrefixes` are deliberately not passed down, and per-run trust starts afresh, so what the user approved for the parent run covers none of the subagent's calls; each goes through the approval gate again.

Replaces parent's:
- `messages` → `[{role: "user", content: prompt}]`
- `systemPromptOverride` ← chosen preset's prompt (if `preset` matches)
- `toolAllowlist` ← tools both the parent and the chosen preset allow (a preset with an empty list keeps the parent's). No tool in common → the child is not started (`kind: "no_tools_in_common"`).
- `onUpdate` / `onStatusChange` / `onMetrics` → no-op (sub steps don't pollute parent UI)

Returns `{ok, depth, preset, answer}` JSON.

## Error envelope

Native tools report most failures as a stringified JSON via the Tauri error channel:

```json
{ "kind": "protected", "message": "path is restricted" }
```

The agent loop passes this to the model as `{"ok": false, "kind": ..., "message": ...}`; an error without a `kind` reaches it as `kind: "unknown"` (`formatToolError` in `dispatch.ts`). The default system prompt instructs the model to read `kind` and adapt — e.g. on `not_found` try a different path, on `outside_workspace` stay in scope.

| `kind` | When |
|---|---|
| `not_found` | The OS reports a file missing, or `old_string` not found (edit) |
| `permission_denied` | OS-level denied, or the call was not approved (Deny, Stop, or a gate with nobody to ask; the reason is kept in the audit row) |
| `protected` | Path matches a protected row or name in the manifest, whether or not anything is there |
| `outside_workspace` | Path falls outside the workspace (home when none is chosen, minus its settings area), whether or not anything is there, or the chosen folder is unavailable |
| `invalid_argument` | Args malformed or path not reachable (empty path, null bytes, `..`, too long, a path the tools may use that is not accessible) |
| `too_large` | Content exceeds its size cap (1 MiB for writes, edits and request bodies; 2 MiB for a patch) |
| `timeout` | The call passed `TOOL_CALL_CEILING_MS` without a reply, or a git or `format_code` call passed its own limit (run_shell reports its own limit in the `timed_out` field instead) |
| `cancelled` | A subagent was stopped |
| `io` | Catch-all I/O |
| `bad_arguments` | Tool args were not valid JSON |
| `duplicate_call` | Dedupe triggered |
| `tool_not_allowed` | Allowlist gate rejected |

## Sandbox

Three complementary layers:

### Protected paths (blocked for the file tools)

The list lives in `src-tauri/security-manifest.json`; the Rust gates and the renderer's risk badge both read it, so they cannot drift. File names are compared the way macOS compares them: case-insensitive, Unicode-normalized, with the characters HFS+ ignores removed, so every spelling the disk treats as the same name matches. Whether a path is inside the workspace is judged the other way round, by what the volume itself does: a workspace folder's name in another letter case is that folder only where the volume holding it ignores case (the usual macOS volume), and on a case-sensitive volume it is another folder, outside the workspace. A new hidden file whose name uses non-ASCII characters that read as a plain name is refused.

Read-blocked: `/Library/Keychains`, sudo state, `/etc`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker/config.json`, `~/.gitconfig`, build-tool settings that can hold registry credentials (`~/.m2/settings.xml`, `~/.gradle/gradle.properties`, `~/.yarnrc.yml`), `~/Library/Keychains`, `~/Library/Cookies`, TCC, Mail, Messages, `~/.tauri` signing keys, Froglips' own store and its WebKit storage, plaintext token stores (git, cargo, Hugging Face, Terraform, Azure, OCI, doctl, fly, wrangler, Vercel, Firebase, Vault, Postgres/MySQL, rclone, `gh`/`glab`/`hub`, gcloud, Claude/Codex CLIs), password-manager data (1Password, pass, LastPass, Bitwarden, Secretive), shell and REPL histories, and the profiles of common browsers (Chrome and its channels, Chromium, Brave, Edge, Arc, Vivaldi, Opera, Yandex, Orion, Firefox and its forks, Thunderbird, Safari) and the Claude desktop app. File names blocked in any folder: `.env*`, `credentials`, `credentials.*`, SSH private-key names (`id_rsa*`, `id_ed25519*`, …), `*_history`, `*.p12`/`*.pfx`/`*.p8`, `*.kdbx`, `*.keychain[-db]`, `.git-credentials`, `.netrc`, `.npmrc`, `.pgpass`, `.pypirc`, `.vault-token`, `.my.cnf`, `.mylogin.cnf`, `.dockercfg`.

Write-blocked: anything inside a `.git` folder at any depth (its config, attributes and hooks name programs git runs; change them through git), anything inside a folder that git takes for a git directory under another name (`HEAD` with `objects/` and `refs/`, or with a `commondir` file), and any change that would make a folder one, also when several files of one call make it together, or a `.froglips` folder (a project's policy and trust marker; edit them yourself), plus all of the above plus `/System`, `/etc`, `~/.aws`, `~/.config/gh`, and everything in the manifest's one inventory of what programs outside the sandbox later run or load (`runsLater`, below). It lists the files known to run code when a shell, editor or tool starts: zsh/bash/sh startup and logout files, fish, git config, vim/neovim/emacs, tmux, `~/.cargo/config*` and `~/.cargo/env*`, nvm's scripts, zsh plugin managers (Oh My Zsh, Prezto, zim, antigen, zplug, zinit), prompt and fuzzy-finder scripts (`.p10k.zsh`, starship, `.fzf.*`), iTerm2 shell integration and AutoLaunch scripts, terminal and window-manager configs (WezTerm, kitty, Alacritty, Ghostty, Hammerspoon, Karabiner, skhd, yabai, SketchyBar, AeroSpace), direnv, mise, IPython startup, REPL and database-client startup files (`.psqlrc`, `.sqliterc`, `.irbrc`, `.pryrc`, `.Rprofile`, `.Renviron`, Julia's `config`, `.ghci`, `.mongoshrc.js`), Mercurial config, PowerShell profiles, `.screenrc`, the files dotfiles commonly source (`.aliases`, `.functions`, `.exports`, `.extra`, `.zshrc.d`, `.bashrc.d`, `*.local` rc files), debugger startup files, curl/wget defaults, the pager's `lesskey` files and rg's config file (also where `LESSKEYIN`, `LESSKEY` and `RIPGREP_CONFIG_PATH` put them; the copy of rg's config a reading command gets leaves out options that start programs or follow links), package-manager settings that choose where code is installed from (pip, gem, conda, yarn, uv), editor user settings and extensions (VS Code, Cursor, VSCodium and its `~/.vscode-oss`, Windsurf, Positron, Trae, Kiro, Sublime, JetBrains, Android Studio, Zed, `~/.config/vim`), Homebrew's `brew.env` (`~/.homebrew`, `~/.config/homebrew`), git's hooks and template folders (`~/.githooks`, `~/.git-templates`) and `.gitconfig.local`, `gh` extensions, Jupyter kernels (`~/Library/Jupyter/kernels`), lab and notebook extensions (in both Jupyter data folders), `~/.jupyter/custom` and IPython profiles, `~/.npm-init.js`, virtualenvwrapper's hooks, bash completion files, app scripts (`~/Library/Application Scripts`), Gradle init scripts in both spellings (`init.gradle`, `init.gradle.kts`, `init.d`), Maven's and Ant's start files, sbt's and Leiningen's global settings and plugins, Neovim's data folder, its bytecode cache (`~/.cache/nvim`) and plug-in state (`~/.local/state/nvim`), direnv's and mise's trust stores, zsh completion dumps (`.zcompdump*`), compiled zsh files (`*.zwc`, which zsh runs in place of the file beside them) in any folder, prompt and plugin-manager caches (powerlevel10k's instant prompt, prezto, antidote, sheldon, zgenom), zsh's function folders (`.zfunc`, `.zsh_functions`) and zsh's startup files in every folder zsh reads them from (home, `ZDOTDIR` from the app's environment or assigned in `/etc/zshenv`, a `.zshenv` or a `.zprofile` in any spelling, `:=` defaults included, and `~/.config/zsh`), and since `ZDOTDIR` may name any folder, zsh's startup names (`.zshrc`, `.zshenv`, `.zprofile`, `.zlogin`, `.zlogout`, `.zcompdump*`, its history and session files) in every folder, plug-in managers' folders (zcomet, znap, zplugin, zpm, zulu, antibody's cache, `~/.fzf`), the plugin manager a variable moves (`ZSH`, `ZSH_CUSTOM`, `ZIM_HOME` and the like), and what the startup files name, read the way the shell would (every assignment, helper variables, the account's and the Mac's name included, continued lines, arrays over several lines and with glob qualifiers, `for` loop words, brace expansion, `${X:+...}` and `${X:-~}` with and without the value, the file's own folder in its usual spellings (`${0:A:h}`, `${(%):-%x}`, `$(dirname "$0")`), `source <(cat file)`, and `source` behind words such as `zsh-defer`, `emulate -c`, `if`, `!` or `--`, in functions, aliases and `eval` strings): the folders their `PATH`, `path`, `fpath` and fish lines add (except home itself, the folders above it, home's top-level user folders such as Documents, Desktop or Developer, relative entries such as `.`, and folders inside a project folder the user chose as the workspace, whose builds replace them, or holding it; home, a folder above it and folders in home's hidden folders or `~/Library` are not project folders), `/etc/paths` and `/etc/paths.d`, the files they source with the folder a glob or loop reads them from (the files a glob over folders matches are read too, `**/` up to four folders down), the programs and scripts they run by path, the files and programs that variables they or the app's environment set name (`BASH_ENV`, `ENV`, `PYTHONSTARTUP`, `INPUTRC`, `GIT_CONFIG_GLOBAL` and other start and config files; the command lines in `EDITOR`, `VISUAL`, `PAGER`, `LESSOPEN`, `GIT_SSH_COMMAND` and the like; code named in `NODE_OPTIONS` and similar), except the programs a build of the chosen project makes, the whole git checkout of a tool in home's hidden folders or `~/Library` that a sourced file comes from, the folders `zstyle` settings name, the npm prefix `~/.npmrc` sets, and what git config includes or names (included files, `core.hooksPath`, `init.templateDir`, every program and script the command lines of its settings and `!` aliases run); home itself, folders above it, home's top-level user folders and the shared temporary folders are never locked whole this way. Where part of a name cannot be worked out (an unknown variable, another command's output), the files there are that it could name are protected, not the folder. Not followed: a file name that comes from a function's argument or from `cd` before a relative `source`, what a plug-in manager is told to load from outside its own folder, programs the user types or starts through an alias, an environment's `activate` script that only an alias or function enters, module folders such as `PYTHONPATH` names outside home's hidden folders, and what lies past the limits (128 files, 256 KB of each, 256 matches of one glob; the log says when there were more files or matches). The same files are protected under `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` and `XDG_STATE_HOME` when those move, Claude/Codex/Cursor settings, macOS Services, login items and the other plug-in folders macOS loads on its own, cron and `at` tables. It lists the toolchains behind launchers: rustup (`~/.rustup`, the toolchains and settings its proxies in `~/.cargo/bin` run), nvm, pyenv, rbenv, nodenv, goenv, jenv, asdf, mise, fnm, Volta, SDKMAN!, opam, juliaup, ghcup, pixi, krew, Mix, pipx and uv tool environments, Go's, Bun's and Deno's installed programs and Go's downloaded toolchains (`~/go/pkg/mod/golang.org/toolchain@*`, `~/sdk/go*`), Composer's global packages, pnpm's home, conda's base environment (named environments and package caches stay writable), RVM, `~/.rubies`, rye, elan, .NET's SDK and tools, Dart's global programs, Flutter's SDK (its downloaded artifacts stay writable), the Google Cloud SDK, Xcode toolchains and Java VMs in home, corepack's package managers, npm prefixes in home (`~/.npm-global`, `~/.npm-packages`, `NPM_CONFIG_PREFIX`) and Coursier's programs, and the program folders shells put on `PATH` in home (`~/bin`, the Python user site's and gem's user `bin`, `~/.docker/bin`, yarn's global folders, the Nix profile). Folders a variable moves (`RUSTUP_HOME`, `CARGO_HOME`, `GOPATH`, `HF_HOME` and the others the inventory names) are protected where the app's environment or the shells' startup files put them, as well as at their default place; for a value that is home itself only the paths the group names below it count (`GOPATH=$HOME` protects `~/bin`, not home), and a value above home or `/` is ignored. It lists the shared program prefixes, `/opt/homebrew`, `/usr/local` and `/opt/local`, whole but for their `var` data folders: a new program there would shadow a system command for the user's terminal and for the app, and their kegs, links, libraries, shell functions and configuration (OpenSSL's config names modules to load, npm's global config a script shell, git's system config hooks) are loaded by both. It lists `/Applications` and `~/Applications` (LaunchServices opens an app found there by name), the model stores the app and its engines load models, chat templates and model code from (this app's downloads, `~/.ollama/models` or `OLLAMA_MODELS`, the Hugging Face `hub` and `modules` folders that MLX and the native engine read, llmpm's models and registry), and the folders the app itself runs programs from outside the sandbox: `~/.local/bin`, `~/.cargo/bin`, `~/.venvs` (including the MLX environment), llmpm's `~/.llmpm/venv`, each system program folder this user can write to (also at a link's real target), and a copy named by `LLMPM_BIN`. Installing into any of these goes through the user's own terminal or the app. So is the code that the copy the app runs of each program loads: its Homebrew keg and the kegs it depends on (with their `opt` links), the app bundle it is part of, and for a script the interpreter it names (the file `env` would find, a link there included) and that interpreter's code the same way, the interpreter's virtual environment or install folder (standard library and site-packages), for a Python outside an environment the user's own packages (`~/Library/Python`), for a launcher the inventory lists as a dispatcher (a rustup proxy) the toolchain folders it runs, and every folder a site-packages folder names (`.pth` path lines and `site.addsitedir` calls, editable installs, linked packages), also when such a file or folder is missing. Other copies of the same program are left alone. A copy whose code comes from a project or user folder the agent works in (inside a git work tree or holding one, `~/Documents` and home's other user folders, or home itself) is not run at all, so that folder stays writable: this is what an editable install of any of these programs does, and the error says to install it from a package into its own environment or with Homebrew. Tools cloned into home's hidden folders (pyenv, nvm) and the Homebrew prefix do not count as projects. The folders are worked out anew for each child: a program installed or upgraded later is protected from then on, and whatever was in its folders before then is trusted as it is. Every program the app starts outside the sandbox, local MCP servers included, gets `OPENSSL_CONF=/dev/null` and `OPENSSL_MODULES=/var/empty`, so OpenSSL reads no config file and loads no provider module (an MCP server's own confirmed variables may name others). Installing into those goes through the user's own terminal. The app starts those programs, and the system tools it uses, by absolute path (`programs.rs`): system and Homebrew folders first, then its own write-protected home folders, and only files owned by root or the user, writable by no one else, in a place the sandbox write-protects or this user cannot write, and loading code only from such places; a program that loads code from home itself, or that is found only through `PATH` where the sandbox can change it, is not run, and the error says where it was found and how to install it where it is. `PATH` puts the system and Homebrew folders before the home folders it adds.

An undo puts a file back, removes the file it created, recreates a folder or moves an entry back only after checking each place it writes or removes with the file tools' write gates and project policy, and together the entries it writes may not make a folder a git directory. Moving an entry back gets the checks `move_path` gives the same move, so a folder is not moved back to a place a protected location would sit inside (a file a shell startup file loads, whether or not it exists yet). These checks lower the risk of restoring into a protected place but do not rule it out. A deleted folder whose contents the gates would not let undo write back (a `.git` folder inside it, for example) is still deleted, and `delete_path`'s result says undo cannot bring it back.

A local MCP server's program is held to the same rule: a name is looked up in that order and only a copy in a place the sandbox write-protects or this user cannot write, with the code it loads, is started, by its absolute path; an absolute path is started only if the same holds for it. Otherwise the server is not started and the error names the file that was found. The server's `PATH` lists the folders in the same order, so an `env node` line in `npx` runs the `node` that was checked. A server's own `PATH` replaces that one (it is passed once) only when every folder in it is write-protected by the sandbox (or a folder whose every entry is protected, such as pnpm's home) or is root's and not writable by this user (a folder that does not exist yet counts only when it could not be made), with no empty entry (which means the current folder), and the interpreter the launcher's `env` line finds along it must pass the same check as the launcher. Each path is judged where it really leads: it must be absolute, a `..` step is refused, and links are followed. Write-protected here means what the sandbox profile itself denies: a folder only the file tools refuse (a `.git` or `.froglips` folder, a credential name) does not count. The same holds for its `NODE_PATH`, `PYTHONPATH`, `PYTHONHOME`, `PYTHONUSERBASE`, `RUBYLIB`, `GEM_PATH`, `GEM_HOME`, `PERL5LIB`, `PERLLIB`, Julia's and R's library paths, `CLASSPATH` and `KUBECONFIG` entries, for files and folders that `BASH_ENV`, `ENV`, `PYTHONSTARTUP`, `PYTHONEXECUTABLE`, `VIRTUAL_ENV`, `CONDA_PREFIX`, `UV_PROJECT_ENVIRONMENT`, `OPENSSL_CONF`, `OPENSSL_MODULES`, git's (`GIT_EXEC_PATH`, `GIT_CONFIG_GLOBAL`, `GIT_TEMPLATE_DIR`, `GIT_DIR`), Docker's, AWS's, gcloud's, uv's, pip's, Bun's, Deno's, curl's and Bundler's (`BUNDLE_GEMFILE` too) variables name, for programs `GIT_SSH_COMMAND`, `EDITOR`, `CC`, `UV_PYTHON`, Cargo's per-target runners and linkers, its rustc wrappers and the like name by path, for paths in `NODE_OPTIONS`, `RUBYOPT`, `PERL5OPT`, `GOFLAGS`, `RUSTFLAGS` and the Java, Maven and Gradle option variables, for `file:` URLs and paths in package-index and find-links variables (uv's, pip's, `GOPROXY`), for npm settings given as `npm_config_*` in any case and Yarn's `YARN_*` paths; variables that set git configuration directly (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`, `GIT_CONFIG_PARAMETERS`) are refused; and for every variable that moves an inventory base (`HOME`, `ZDOTDIR`, the XDG folders, `CARGO_HOME`, `RUSTUP_HOME`, `NVM_DIR`, `GOPATH` and the others): such a variable may name only the place the inventory protects for it or a folder the sandbox write-protects or this user cannot write. Otherwise the server is not started and the error names the variable and the folder. The package launchers keep everything they fetch in `~/Library/Application Support/com.joseph.froglips/launchers`, which the sandbox write-protects, and read configuration only from places the sandbox write-protects or this user cannot write (the user's own `~/.npmrc` and `~/.bunfig.toml` are write-protected and still apply): npm gets that folder's cache and an empty global prefix (so a package planted in Homebrew's global `node_modules` is not run), `NPM_CONFIG_GLOBALCONFIG=/dev/null`, uv its cache, tool and Python folders there, `UV_NO_CONFIG=1` and `UV_PYTHON_PREFERENCE=only-managed` (a uv tool runs on a Python uv downloads there, not on a Homebrew, pyenv or other Python installed elsewhere), bun its cache, global and temporary folders, and deno its cache. A variable the server's own confirmed settings name keeps its value when it passes the checks above, and it cannot turn `UV_NO_CONFIG` off or `UV_PYTHON_PREFERENCE` away from `only-managed`. Not covered: code a server's arguments name (a script, a project folder for `uv run` or `node`) is the user's choice and runs as it is; keep such servers outside folders the agent works in.

The inventory (`runsLater` in the manifest) is a list of groups: base folders (home-relative, absolute, or every zsh startup folder), variables that move a base, and paths below each base. A path with `*` is a pattern: entries matching it, new ones too, are protected, except the names a group leaves out. The Python user site (`~/Library/Python`, `~/.local/lib`, and `lib` and `bin` under `PYTHONUSERBASE`) is protected whole: its `*.pth` files and `usercustomize`/`sitecustomize` modules run when Python starts, and every module in it is imported ahead of a Python's own packages, also a module a `.pth` line imports. `~/.jupyter/*_config.py` runs when Jupyter starts. Node looks for a package a program asks for but does not ship (an optional dependency) in `node_modules` in every folder above the program, then in `~/.node_modules` and `~/.node_libraries`, so `~/node_modules`, `~/Library/node_modules`, `~/Library/Application Support/node_modules` (the folders above the MCP launchers' package folder) and those two are entries of this kind too; a project's own `node_modules` is not. Those entries are write-blocked; ordinary packages in the Node folders and in a project's virtual environment are not. The folder and the folders above it can't be moved or removed by the file tools, and `move_path` refuses to move anything there.

A protected row reached through a symlink (for example `~/.zshrc` linked into a dotfiles repository) is also protected where the link really points, by the file tools, the write gate and the shell sandbox alike. Every symlink on the way is protected too (for example `~/dotfiles` or `~/Dropbox` when they are themselves links): the file tools, the write gate and the shell sandbox refuse to replace, remove or move it, which makes it harder to point the row somewhere else. What the link leads to stays ordinary apart from the row itself. Links found in protected folders (two levels down, at most 1024 entries of each folder and 40,000 in all) are followed too: writing through one would change where it leads, so its target is protected (unless that is home, a folder above it, or one of home's standard or shared folders such as Documents or `~/.config`), and for a link in a program folder (`~/.local/bin/tool` leading to `~/.local/share/tool/versions/1.0`) also the install folder it leads into, when that is in a tool's own folders (home's hidden folders, `~/Library`, or outside home), and the code that program loads; targets inside a project folder the user chose as the workspace (not home, a folder above it, or a folder in home's hidden folders or `~/Library`) stay writable.

Paths spelled through the data volume (`/System/Volumes/Data/Users/...`) are compared under their short spelling (`/Users/...`), and choosing `/System/Volumes/Data` as the workspace counts as choosing `/`.

Folders above a protected entry (for example `~/.config`, `~/Library/Application Support`, home itself) cannot be moved or removed by the file tools, whether or not the entry exists yet and also when the folder is a symlink, and `move_path` will not move a folder to where a protected entry would end up inside it, so `move_path` makes it harder to carry protected files aside or plant them ready-made.

### Workspace root (file tools)

`agent_set_workspace(path)` canonicalizes the path and stores it in `agent/workspace.rs`, behind the same lock as the runs that hold it. Persisted to settings.json. When set, every path passed to a file tool must start with the canonical workspace root (after the path itself is canonicalized — symlink escape closed). The tools then open, write, move and delete that canonical path with `O_NOFOLLOW_ANY` and directory-relative calls (`agent/safe_io.rs`), so a symlink swapped into the path after the check is refused instead of followed.

When unset, the file tools work in your home folder (still subject to the protected list and OS permissions). While the workspace is the whole home folder (unset, home, or a folder above it), the file tools, search, folder watches and folder ingest also leave out the home settings area: every hidden entry directly in home (`~/.something`), `~/Library` (except iCloud Drive and `~/Library/CloudStorage`), and a folder in home that `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` or `XDG_CACHE_HOME` names (in the app's environment or a startup file), since tools keep their settings there as in `~/.config`. Choosing a folder there as the workspace makes it usable. If the chosen folder is unavailable, for example an unplugged drive, file and shell tools are refused until it returns or another folder is chosen; the app does not fall back to your home folder.

### OS sandbox on shell/code (Seatbelt, default-on)

The protected-path list above is enforced by the *filesystem tools* — it does nothing for a `run_shell`/`run_code` command that `cat`s a credential file directly. So those two tools additionally run their child under a macOS Seatbelt profile via `/usr/bin/sandbox-exec` (`agent/shell.rs` `base_command`). The profile is `(allow default)` with these deny rules, generated from the same manifest:

- writes, by who let the command run (`Reach` in `agent/cage_writes.rs`; `asked` and `full_access` are bound into the approval token). A command or snippet a person approved in the dialog writes anywhere except in the protected rows below and in home's settings area (hidden entries directly in home, `~/Library` apart from iCloud Drive and `~/Library/CloudStorage`, and the XDG folders named next); a workspace chosen there, the tool caches and the added folders stay writable. With Full access on (counted only while the saved setting covers the current workspace; Flows and remote runs never send it) only the protected rows are refused. For one nobody was asked about (approved automatically, scheduled, unattended or remote) every write is refused except in these places: the workspace (when none is chosen, the home folder without its hidden entries and `~/Library`, apart from iCloud Drive and `~/Library/CloudStorage`, and without a folder in home that `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` or `XDG_CACHE_HOME` names in the app's environment or a startup file, as the file tools use it; a workspace that is a system folder, a folder many tools share such as `~/.config` or `~/Library`, app settings or a protected row adds nothing), the command's own temporary folder, `/tmp`, `/var/tmp` and the user's temporary and cache folders in `/var/folders`, `/dev/null`, `/dev/zero`, `/dev/tty`, the random devices and the child's own descriptors (`/dev/fd`), the tool caches in the manifest's `cageWrites.toolCaches` list (Cargo's registry, git checkouts and cache databases, the pip cache, Go's build and module caches, Gradle's caches, daemon and native folders, `~/.m2/repository`, the Yarn, pnpm and Bun stores, Dart's package cache, Xcode's DerivedData, NuGet's packages and HTTP cache, Zig's cache, Stack's package index, snapshots and Setup programs, Cabal's packages, store and logs, Hex's packages, Ivy's and Coursier's caches, Julia's packages, compiled files, registries, artifacts, clones and logs, Poetry's caches (not its shared virtualenvs), Composer's cache, Android's cache and named `~/Library/Caches/<tool>` folders; toolchains are never among them: the Gradle versions the wrapper downloads, sbt's launcher downloads and compiler bridges, Kotlin/Native and the Java versions Coursier unpacks are write-protected rows; nor are caches a tool runs code from without a build, see the next point; an entry that is or holds a protected row is left out, and rows it names stay refused inside it) and the folders the person added under Agent settings > **Folders commands may write to**. Those are added only through the native folder picker (`agent_write_folders_add`; a settings patch cannot change them), are stored as their real path, are checked again for every command, and are refused when they are `/`, home or a folder above it, a system folder, a folder many tools share, inside `~/Library/Preferences`, or are, lie inside or hold a protected row. Every place is named as it is spelled, so one replaced by a link stays refused where the link leads, and a hard link to a file outside these places can't be made in them. The rules below still refuse their rows to every command, whoever let it run, and a project's `.froglips` folder is refused at any depth, as for the file tools; a project's `.git` folder stays writable so git keeps working. A failed command that reports a refused write gets a note naming the path and saying whether it can be added in Settings (naming the folder to add, a tool's missing folder in `~/.cache` or `~/Library/Caches` as the one to make and add, and how the folder picker shows hidden folders) or has to be changed from the user's own terminal; a write refused inside a tool cache whose folders don't exist yet names the folder to make;
- no write, whoever let the command run (Full access included), to a cache that programs outside the sandbox run or load code from without checking it. In home these are write-protected rows: the npm cache (`npx` runs what is in it), uv's, Deno's and Homebrew's caches, the browsers and apps Playwright, Puppeteer, Cypress, Electron and electron-builder download, and what `pnpm dlx` installed. In `/tmp`, `/var/tmp` and the user's temporary and cache folders in `/var/folders`, which stay writable otherwise, they are refused by name after every allowed place (`LOADED_FROM_TEMP` and `LOADED_FROM_CACHE` in `agent/cage_writes.rs`): `xcrun_db*`, `node-compile-cache`, `v8-compile-cache*`, `jiti`, `node-jiti`, `tsx-*`, `ts-node*`, `ts-jest`, `jest_*`, `metro-*`, `haste-map-*`, Playwright's transform cache, `bunx-*`, Clang's module caches and `com.apple.DeveloperTools*`. Commands get caches of their own instead (`agent/cage_caches.rs`), in `froglips-tmp` in the user's system cache folder, named by `npm_config_cache`, `UV_CACHE_DIR`, `DENO_DIR`, `HOMEBREW_CACHE`, `PLAYWRIGHT_BROWSERS_PATH`, `PUPPETEER_CACHE_DIR`, `CYPRESS_CACHE_FOLDER`, `electron_config_cache`, `ELECTRON_BUILDER_CACHE`, `CLANG_MODULE_CACHE_PATH`, `xcrun_db` and pnpm's cache settings; the browsers Playwright and Puppeteer and the app Cypress already downloaded in home are copied there before a command starts, and other packages are downloaded again the first time. These folders are shared by all commands, so one command can change what a later command runs from them, inside the sandbox. A refused write there gets a note naming the variable to keep;
- no read, write or socket connection inside every row marked `sandboxDeny` (keys, keychains, token stores, password managers, histories, browser profiles, Froglips' own data);
- no write to any write-protected row (startup files, LaunchAgents, tool configs, system paths);
- no rename, removal or creation of any folder above those rows, to make it harder to move a protected folder aside and replace it, or to create a missing one as a link or a prepared folder that holds a protected file. Before a `run_shell`, `run_code` or AppleScript child starts (not for git or formatters, which write nothing outside the project), folders build tools make on first use are created empty, mode 0700, when they are missing: `~/.config`, `~/.cache`, `~/.local`, `~/.gradle` and `~/.m2` always, and `~/.cargo`, `~/.docker`, `~/.julia`, `~/.ipython`, `~/.jupyter`, `~/.sbt`, `~/.lein`, `~/go`, `~/.bun`, `~/.composer`, `~/.nuget`, `~/.dotnet`, `~/.cabal`, `~/.swiftpm`, `~/.bundle`, `~/.terraform.d`, `~/Library/pnpm`, `~/Library/Jupyter`, `~/.gem` and `~/.pub-cache` only when that tool is installed. Other missing folders above a protected row (for example `~/.ollama`) can't be created from inside the sandbox — install those from a terminal. The same goes for the Python user site, which is protected whole: `pip install --user` goes through a terminal (a virtual environment in the project still works), and since gem's user `bin` folder is protected, a user install that adds programs, a `gem install --user-install` for a Ruby with no folder yet, a global npm or yarn install into home, a first corepack download, `dart pub global activate`, `zcompile` and an RVM install go through a terminal;
- no write to the inventory's pattern entries (Jupyter config, `.zcompdump*`, every entry of a program prefix but `var`), new ones included, no entry whose name ends in `.zwc` and no entry with one of zsh's startup names anywhere;
- no write, replacement or removal of any symlink on the way to a protected row;
- rows reached through a symlink are also denied at the link's real target;
- no connection to the SSH agent socket, and `SSH_AUTH_SOCK`, `*_DSN`, `DATABASE_URL` and URL-embedded passwords are removed from the environment;
- no connection to any local (unix) socket except the system resolver, the system log and sockets in the child's own temporary folder, and no writing to a named pipe outside that folder and `/dev`. Local command servers (tmux, screen, Docker, OrbStack, Colima, editor and REPL servers) run outside the sandbox and do what their clients ask, so the profile denies connecting to their sockets. Children get `TMPDIR` set to that folder (`froglips-tmp` in the user's temporary folder, kept short so socket paths fit), so tools that make their own sockets or pipes there (Python multiprocessing, test runners) keep working. Since the sandbox judges a socket by where it is when the child connects, another program's socket may not be brought into that folder: no socket or named pipe outside it may be created, renamed or removed, and in the shared temporary folders (`/tmp`, `/var/tmp` and the user's `/var/folders` ones, at any depth) no private folder (one others cannot read, as tmux, ssh-agent, editors and launchd make for their sockets) and no folder named like a known server's (tmux, zellij, ssh-agent, Neovim, Emacs, screen, X11, launchd's ssh-agent) may be renamed, removed or opened up with chmod. Folders that mktemp(1) and Foundation make there themselves (`name.XXXXXXXXXX` in the user's temporary folder, `/tmp/name.XXXXXX`, safe-save folders) stay free, so a script can clean up after `mktemp -d`; a private folder of its own elsewhere in `/tmp` may stay behind. The socket folders of container engines and terminals in home (`~/.docker/run`, `~/.orbstack`, `~/.colima`, `~/.config/colima`, `~/.lima`, `~/.rd`, `~/.local/share/containers`, `~/.local/share/wezterm`, Docker Desktop's container) and Watchman's are write-protected rows, so they cannot be moved either. Sockets in user-renamable folders outside the protected rows are not covered. A database or other server reached over `127.0.0.1` is not covered: connect to it by TCP, and keep servers that run commands for any local client off when the agent runs untrusted code;
- no connection to the app's own model servers, whose APIs change models and their templates outside the sandbox, or to the other local servers the app uses: Ollama's port (11434), the ports of custom backends, remote MCP servers and chat and mail servers (Matrix, Mattermost, IMAP, SMTP) saved with a loopback name or address, or with one of this Mac's own network addresses (as it has them when the setting is saved or the app starts) and a port of 1024 or above written in the address, the browser tool's Chrome DevTools port (41923, in builds with that tool) and, while they run, the MLX and llmpm servers' ports are refused on every address, with or without a proxy, and a failed command that names one (in its output, or in the command when its output reports a refusal that names no file) says why. With `use_ollama: true` (`run_shell`, `run_code`, `task_create`) a person may allow one call to reach Ollama's port; the flag is bound into the approval token, asks every time (unless Full access is on), and leaves the other model servers closed. A command, or a background task from `task_create`, keeps the rules it started with: a port added after it began (a backend saved, or the MLX or llmpm server started, later) is not refused to it. A server saved on this Mac without a port in its address (`https://localhost`, a mail server left on its standard port), or on a port below 1024, is not held back: the sandbox can refuse a port only on every host at once, and refusing 80, 443, 993 or 465 would cut commands off from the web or from mail. Give such a server a port of its own (1024 or above) to keep commands away from it. A proxy on this Mac that forwards to this Mac's own addresses is outside the sandbox and is not covered;
- without Full access, no connection to a debugger, browser DevTools or Jupyter port that one of the user's programs outside the sandbox has open when the command starts (`agent/debuggers.rs`), since whoever connects to one runs code in that program. They are found from what each listening program was started with (`--inspect` and its relatives, `NODE_OPTIONS`, `--remote-debugging-port`, Java's `jdwp`, Delve, `debugserver`, debugpy's adapter, Jupyter servers and kernels), and by port for Node's 9229 and Chrome's 9222 unless a program that forwards ports to a container, phone or other computer (Docker, OrbStack, `ssh`, `kubectl`, `adb` and the like) holds them. A failed command that names such a port gets a note with the program and what to do. Debugging inside the sandbox is not affected: `node --inspect` and its client in one command, a program debugged as a background task, and browsers that tests start themselves. With Full access on, a command may attach to a program the user is debugging. Not covered: a debugger opened after the command began, and one a program opens by its own code on a port of its own choosing. The folders where running Jupyter servers and kernels keep their keys (`~/Library/Jupyter/runtime`, `~/.local/share/jupyter/runtime` and where `JUPYTER_RUNTIME_DIR` or `JUPYTER_DATA_DIR` put them) are `sandboxDeny` rows; children get a `JUPYTER_RUNTIME_DIR` in their own temporary folder, so a notebook a command runs itself works. Every other server on this Mac's own addresses stays reachable, as dev servers and databases must: one that runs what it is sent without asking who sent it (an nREPL or other REPL server, a database with no password, an automation tool's HTTP server) lets a command act outside the sandbox, so give such a server a password or stop it while the agent works;
- no sending Apple Events to other apps (this also covers AppleScript run inside a program), no launching apps or URLs through LaunchServices (`open`; a failed `open` gets a note), and no running `osascript`, `automator`, `shortcuts`, `crontab`, `at` or `batch`. launchd already refuses job submission from sandboxed processes;
- no listening on those model-server ports either, so a command can't stand in for a server that isn't running, with the same note, and none on the port of a proxy on this Mac while one is set (connecting to it stays allowed; a command or background task that started before the proxy was set is not covered);
- unless a person allowed the call to (`use_mac: true` on `run_shell`, `run_code` or `task_create`; see below), no attaching, mounting, unmounting or ejecting disks, images, file systems and network shares: the mount and unmount calls, the services that mount where a caller asks (DiskArbitration, the disk-image helpers, FSKit's `fskitd` and the older UserFS services, which mount FAT, exFAT and FTP volumes in user space, also from a device the command may only read, StorageKit, CoreStorage, `automountd`, NetAuth and NetFS's plug-in host) and the `hdiutil` and `diskutil` programs are refused, so a plain `hdiutil attach` into `/Volumes` or `mount -F -r` of an attached FAT drive fails too and a failed command gets a note; a path the system's automounter is configured for still mounts when it is opened, as for any program; `hdiutil create` is refused with it. Under the same condition no changing app or system settings (`defaults write`; the settings service refuses a client that may neither change settings nor write the settings file), no pasteboard (`pbcopy`, `pbpaste` and every app framework that uses it; `pbcopy` and `pbpaste` are refused outright, and a failed command gets a note). Without exception, no registering apps or URL handlers with LaunchServices, and no reaching the command services of Hammerspoon, SketchyBar and MacVim, which run what any program sends them (other apps' own services are not closed, since builds, signing and test tools use many). With `use_mac: true`, bound into the approval token, a person allows one call to use disks, the pasteboard and settings, for example to build a `.dmg`; under Full access it needs no answer, and no other approval covers it. The disk, pasteboard and settings services act outside the sandbox, so what that call does through them is not held by the file rules, except that the settings in a protected file (a terminal's, for example) still can't be changed;
- no inspecting, signalling or controlling processes outside the command's own sandbox: another program's details, open files, memory and task ports (control, read, inspect and name) are refused, and so is every signal to a process outside it, so a command can't stop, freeze or kill another program, Froglips itself (whose sweep would then not run) or what an earlier command or background task started (each command is a sandbox of its own; stop a background task with `task_cancel`, and another program with `kill_process`), and a refused `kill` gets a note. The command's own processes stay visible and in reach (`pgrep`, `kill` of its own children and itself, `lsof` on them, `lsof -iTCP -sTCP:LISTEN` lists its own listeners). A process list with arguments, and the environment of a same-user program that is not one of macOS's own, still come from the system without a sandbox check, which no sandbox rule closes. That includes the variables the app gives a local MCP server, values saved in the Keychain among them: while the server runs, any program you run, approved commands included, can read them. Give a server only the tokens it needs, and prefer one that reads its token from a file or the Keychain itself: a variable listed to be given as a file reaches the server only as the path of a 0600 file (`NAME_FILE`) in a fresh 0700 folder in the app's data folder, which agent commands can neither read nor list, removed when the server stops (or, after a crash, when the app next starts).

Every caged child (shell, code, AppleScript, git, formatters) starts in its own session with the file-size and core limits, as its own responsible process (`responsibility_spawnattrs_setdisclaim`, `agent/cage.rs`), so the privacy permissions macOS gave Froglips (Accessibility, Screen Recording, Automation, microphone, camera, Full Disk Access) are not lent to it, and with only its standard streams open. AppleScript is the one exception to the responsible-process rule, since driving other apps with those permissions is its purpose. For a project in Desktop, Documents or Downloads, macOS may ask whether a command's program may use that folder. Each command's profile carries a mark; when the command ends, times out or is cancelled, every process still carrying it is stopped, also ones that started a session of their own or were adopted by launchd, and when the app quits (and, after a crash, when it starts again) every process of its cages is stopped. Each process found is frozen at once and killed at the end, and the search goes on until two looks in a row find none and see no new process vanish before it was checked, for up to 3 seconds, so a process that keeps starting a new one and exiting is caught too (a fork bomb that outruns 3 seconds of this is not). Since a command can't signal Froglips, it can't stop the app to escape this; if Froglips is force-quit or crashes, what is left is stopped when it next starts. So, fork bombs aside, nothing a command starts outlives it: a server that has to keep running goes through `task_create`, which runs until its command ends or is cancelled when a person approved it in the approval dialog, and for at most 10 minutes otherwise (and stops when the app quits).

These rules reduce what an approved command can do; they do not remove the risk, so approve only commands you trust. Builds in the workspace keep working (git, npm and yarn installs into the project, a Python virtual environment, Cargo, Go and clang module builds). The trade-offs: anything that installs into or configures the home folder or the system fails with a note (`brew install`, `npm install -g`, `pip install --user`, `cargo install`, `git config --global`, writing a dotfile, a new rustup toolchain or version-manager version, a download into the shared Hugging Face cache, a new app, a database data folder under Homebrew's `var`, pre-commit's hook environments, a Gradle version the wrapper has not downloaded yet, sbt's first download of a version, Kotlin/Native toolchains, Julia's global environment (`Pkg.add` outside a project), Poetry's shared virtualenvs (`POETRY_VIRTUALENVS_IN_PROJECT=true` keeps one in the project), a tool's first set-up of its folder in home such as `~/.stack` or `~/.hex`); run those in your own terminal, use the app's own model downloads, point the tool at a project folder (`HF_HOME=./.hf`), or add a folder under Agent settings. Those of them that are no protected row work with Full access on, and Homebrew's `var` also for a command a person approved. Programs that need a terminal of their own (`script`, `expect`) can't open one. The writable tool caches are shared with the user's own terminal, and tools reuse what is there without checking it again, so a command can still leave code in a cache that a later build outside the sandbox runs. The sandbox limits what an approved command can change; it does not make building an untrusted repository safe. The per-call approval prompt is the primary boundary.

Network and ordinary build inputs (`~/.gitconfig`, `~/.npmrc`, `~/.aws/config`, project files) stay **allowed** to shell commands so git/npm/cargo/python builds keep working (`~/.aws/credentials` and `~/.aws/sso` are denied). `write_file` and `write_files` may create a `.env` or `.env.*` file where there is none when a person allows that call (`new_env` and the content are bound into the token): not directly in the home folder, not through a link, mode `0600`, created with `O_EXCL`, not recorded for undo. The file-name rules (`.env*`, …) apply to the file tools and to plain reading commands (see `run_shell` above), not to other shell commands, so projects that read their own `.env` still build.

If the sandbox can't be applied (`sandbox-exec` missing or the profile rejected), the reason is written to diagnostics and `agent_sandbox_status` reports it; `run_shell`, `run_code` and `applescript_run` then refuse to run, and the error says so. The commands take an `allow_unsandboxed` flag, bound into the call's one-time approval so a token for a sandboxed run can't start an unsandboxed one, but the app has no control that sets it yet, so these tools stay off until the sandbox works again. Background, scheduled, unattended and remote runs never run commands without it. `FROGLIPS_NO_SHELL_SANDBOX=1` turns the sandbox off with the same rules. This composes with the other shell hardening in `capped_output(…, Spawn::Caged)`: a secret/loader-key env scrub, `setsid`, its own responsible process, every process the command left stopped when it ends, times out or is cancelled, and `RLIMIT_FSIZE`/no-core. The per-call approval prompt is still the primary boundary; the sandbox is defense-in-depth for an approved-but-malicious command.

`applescript_run` runs under the same file and network rules as a command (local sockets, and the proxy confinement while a proxy is set, also for its `do shell script` commands) but is allowed to send Apple Events and keeps the app's macOS permissions, since driving other apps is its purpose, so every call is classed above normal risk: no advance approval or policy covers it, and in chat it asks every time (a Flow card with auto-approve on approves it itself; see the Flow approval rule below). The apps it drives are not sandboxed. The profile denies Apple Events from shell and code children.

The git tools and `format_code` use the same wrapper with stricter rules on top (no programs but the tool itself for git, no network, writes confined as described in their sections).

## Authorization model

Beyond the path sandbox, the agent's authorization layer enforces:

- **Full access is the user's standing answer, off by default.** It is saved in
  `settings.agent_full_access` (`everywhere`, or a list of project folders),
  which only the main window can write and no tool can. While it is on, a call
  runs as if a person had approved it, unless `fullAccessStop` names a reason to
  ask. That check reads the call itself; what a started program does is not
  visible to it. `delete_path` moves to the Trash (`to_trash`, bound into its
  token). Project deny rules, the sandbox and the protected paths still apply.
  Subagents inherit it; Flow cards and remote messages do not. The rules in the
  rest of this section describe a run without it.
- **No blanket subagent inheritance.** Subagents do not inherit the parent's
  session-wide shell/write approvals (see `spawn_subagent` above).
- **Repo-supplied policy cannot auto-approve.** Auto-approve entries in a
  repo-local policy file are ignored, and `run_shell` / `applescript_run` can
  never be auto-approved from a project policy. When a project policy is in
  effect, the agent toolbar shows a **Policy: project** chip in agent mode,
  whose tooltip names the file, and each agent run under a repo-supplied one
  also notes it in the Diagnostics panel.
- **Deny rules add up the tree.** Every honored policy from the working folder
  up to the root applies its `denied_write_paths`; the nearest one supplies
  the rest. A nested policy can add deny rules but never drops one from a
  policy above it, and one that is not honored (untrusted, unowned or
  unreadable) hides nothing. The toolbar chip lists the policies a deny rule
  came from.
- **Deny rules compare names the way macOS does** (Unicode normalization and
  full case folding, the same folding as the protected-path lists), in both the
  Rust and renderer checks; allow rules compare by ASCII case only, so a fold
  never widens what is allowed.
- **Screen captures are never approved in advance.** `screenshot` and
  `cu_screenshot` are never covered by "Allow remaining routine actions", a
  session switch or a policy. A Flow card its owner armed as unattended that
  lists `screenshot` still takes captures without asking (Computer Use tools
  are not offered to Flow cards).
- **Approval windows arm before any choice works.** Allow and every checkbox
  stay inactive until the window has been shown with no pointer, wheel or key
  input for a short time; earlier input restarts the wait, choices are cleared
  when it arms, and scrolling before then does not count as reading.
- **A window over a request holds its answer back.** Agent commands may open
  windows (GUI builds, tests and games need to), so the approval window asks
  `agent_request_cover` (`agent/covered.rs`) every 400 ms, and again when Allow
  is clicked, whether a drawn window of a process in the agent's sandbox lies
  in front of Froglips and over the request. While one does, Allow is inactive
  and the request names the program and offers to stop it (`agent_stop_cover`,
  which stops only a process in that sandbox); Deny always works. Native
  questions (`mcp/confirm.rs`) are asked again when the yes came with such a
  window over them. Windows of other programs do not count, and neither does
  anything when the window list cannot be read or takes over a second.
- **Body-bearing `http_request` is elevated risk** — no advance approval or
  policy covers it, so in chat it asks every time; a Flow card with
  auto-approve on approves it itself (see the Flow approval rule below).
- **Computer Use is quadruple-gated and OFF by default.** The `cu_*` desktop-
  control tools are advertised + permitted only when `settings.computer_use_enabled`
  is true. When off they are dropped from the system prompt AND hard-blocked at
  dispatch and in `executeTool` (`kind: "computer_use_disabled"`), so a hallucinated
  `cu_*` call is refused. When on, each action (every `cu_*` tool but
  `cu_cursor_position`) still needs an approval (screenshots, clicks, drags,
  scrolls, typing and key presses every time; pointer moves may be covered by
  the per-run option or a user-level policy), a payload-bound Rust
  approval token (`verify_bound`), and a macOS permission: Accessibility for
  input (`AXIsProcessTrusted`, checked driver-side, fails closed), Screen
  Recording for screenshots.
  macOS keeps the Accessibility and Screen Recording permissions granted to
  Froglips until the user removes them in System Settings → Privacy & Security.
- **MCP tool descriptions stay out of the system prompt.** The prompt lists
  MCP tools by name only; each description travels in the tool definition as
  one plain line with role tokens made inert, and schema descriptions get the
  same treatment. A tool whose schema hides role tokens, fence tags or
  invisible characters in names, enum values or defaults is skipped. The tool
  audit log redacts secrets, and raw MCP protocol lines are no longer logged.
- **MCP tools are risk-classified and require confirmation.** An MCP
  server's tools are treated as untrusted: every MCP tool call is
  confirmation-gated and is not covered by session approvals or a project
  policy (a Flow card with auto-approve on, `unattended`, that the user
  allowed any site for is the exception; see the Flow approval rule below). Identified via `isMcpToolName(...)` (names
  are minted at runtime as `mcp__<server>__<tool>`; static deny lists alone
  could never enumerate them).
- **One permission check.** `permissions.ts` decides from the allowlist
  (absent = all tools, `[]` = none), the tools and MCP servers switched off
  in Skills & Tools, and the Computer Use switch. The same check filters the
  advertised tools, gates each call in the loop, runs again inside
  `executeTool`, and applies to every step of a replayed skill. The runner
  reads the saved switches at the start of every run and adds them to what
  the caller passed, so Flow cards and remote runs obey them too; an
  unattended run that cannot read them does not start (`isUnattendedRun`:
  a Flow or remote origin, or no chat origin and conversation 0 or a Flow
  run id, subagents counted as their root).
- **Every dangerous tool declares its risk rule** (`risk` in the registry:
  fixed, or decided from its files, command, code, script or request). A
  dangerous tool with no rule counts as above normal risk, so in chat no
  session, per-run or policy approval covers it; a failed classifier counts
  as destructive.
- **Path-aware risk escalation for writes.** `tool-targets.ts` lists every
  path a call writes or removes (`write_file`, `write_files`, `edit_file`,
  `multi_edit`, `apply_patch` headers including renames, `format_code`,
  `make_dir`, `move_path`, `copy_path`, `delete_path`), and the same list
  feeds project deny rules, this check and the confirmation summary. A call
  is escalated to `destructive` when any target lands in a sensitive
  location — `/etc/`, `~/Library/Launch{Agents,Daemons}/`, the manifest's
  protected rows in home (shell and tool startup files, version files such as
  `~/.tool-versions`; a project's own file of the same name is ordinary), the
  names tools read in any folder (`.envrc`, `.claude`, REPL startup files),
  compiled zsh files (`*.zwc`) anywhere, `~/.ssh/`, `~/.aws/`, `~/.gnupg/`, `.git/config`,
  `.git/hooks/`, `.gitattributes`, `.gitmodules`, or any `*.app` /
  `*.command` / `*.terminal` / `*.workflow` / `*.tool` bundle (root or
  internal writes), or when its files cannot be determined. Lexical `..`-collapse runs before the prefix check so
  `~/foo/../../etc/hosts` doesn't slip through as "normal". The session
  blanket `approveAllWrite` cannot waive a `destructive` risk — the
  confirmation modal still fires.
- **Deny reason taxonomy.** `ConfirmDecision.reason` carries one of
  `"user_allow"` (human clicked Allow), `"user_deny"` (human clicked Deny),
  `"aborted"` (run-level abort fired while the modal was open),
  `"unattended_denied"` (the gate of a Flow card or remote chat run refused it) or `"needs_person"` (a gate
  with nobody to ask met a tool only a person may approve). The
  taxonomy is preserved in the audit row's `errorKind`; the model-facing tool body collapses all
  deny paths to a single learnable `kind: "permission_denied"`.
- **Workflow approval — per-card `unattended` flag** is the only knob. The
  run-panel "Auto-approve file writes" checkbox + the workflow's approval
  modal have both been removed; per-call gating in workflows now collapses
  to: if `card.unattended === true` the card approves its own tool calls,
  except `IRREVERSIBLE_TOOLS`, `OUTLIVES_RUN_TOOLS` and calls whose risk
  class is `destructive` or `pipe-from-network` (MCP tools excepted: they
  always classify as destructive, and arming plus the site choice approve
  them), with the Rust write-layer gates and the shell sandbox still
  applying (the shell-risk check is a pattern heuristic, not a security
  boundary);
  otherwise every call that needs
  approval is denied, because a Flow has no one to ask. A run the user starts
  asks before it begins (`questionsBeforeRun`, `PreRunDialog`): approving runs
  copies of those cards with `unattended: true` for that run only
  (`cardsForThisRun`); the saved cards are not changed. Cards marked
  `needsReview` are refused before any question. Scheduled runs use the
  same rule. `OUTLIVES_RUN_TOOLS` never reach the card's gate
  (`withPersonOnlyTools`): in a run the person started they go to
  `RunWorkflowOptions.askPerson`, the provider's approval window with no
  run-wide choices, and run only on `reason: "user_allow"`; a scheduled run has
  no `askPerson`, so the card's run gets `noPersonToAsk` and those tools are
  neither offered nor run (`needs_person` if called). A card's `verifyCmd` must be one line of visible text (no line
  breaks, control, format, private-use, unassigned, default-ignorable or
  blank-looking characters, and no accent marks without a letter under them);
  `create_flow`, the editor (a single-line field) and the runner refuse other
  text, and an imported card with such a command cannot be armed until it is
  edited. It then goes through the same disabled-tool check, risk class,
  project policy, approval and audit row as `run_shell`, and runs exactly as
  the Arm banner shows it. A command that is refused or cannot start fails the
  card (a dry run excepted), so no score is reported without it.
- **One start check for every Flow entry point** (`workflow/review.ts`): Run,
  run one card, run from here, Test, the scheduler and `runWorkflow` itself
  refuse a card with `needsReview`, and no model is preloaded before that check
  passes. `runWorkflow` holds a run lease (`agent_run_begin`) for the whole
  chain, uses the folder the lease names, loads the project policy and the
  user's disabled tools and MCP servers once, and refuses an auto-approved or
  scheduled card whose `armedWorkspace` names another folder (a scheduled run
  also refuses one with none, and holds its first card to the same rule). Every card is pinned to that folder (`workspacePinned`) and stops
  instead of following a change. Leases are per window, page load and run: a
  reload drops only the earlier page's runs, a remount drops none, and the run
  provider stops its flow when it unmounts. A router route only narrows its
  card's tools.
- **Flow egress**: every card runs with `egressPolicy` `{mode: "deny",
  allowedHosts: <hosts named in its prompt>}` unless the user ticked **Let it
  send requests to any site** for it (`egressAck`, then `"allow"`). The agent
  loop applies the rule once the run holds local, private or untrusted content.
  A listed host matches only itself, never a sub-domain (both compared in
  `canonicalHost` form after URL parsing, so letter case, a trailing dot, a
  leading `www.` and IDN or full-width spellings of the same name are
  ignored): a link whose host is not one exact site (a wildcard such as
  `*.example.com`, written out or percent-encoded) adds nothing to the list,
  and the card's safety panel shows such addresses.
  Shell commands (`run_shell`, `verifyCmd`) and MCP servers reach the network
  on their own and the site limit does not cover them, so an auto-approved
  card that has them runs only with `egressAck` set: the banner and card
  editor ask for it, a manual run asks before it starts, and `assertMayStart`
  and `runWorkflow` refuse a run (scheduled runs with a notification) without
  it.
- **Text between cards is data**: the handoff, sub-run hand-offs, the values
  `workflow_get`, `workflow_keys` and `workflow_get_prior_run` return, and the
  skill descriptions and steps from `workflow_list_skills` and
  `workflow_get_skill` are wrapped in `<untrusted-data>`; numbers and booleans
  pass as they are. Fence tags inside the text are removed until none is left,
  so nested or split tags cannot close the fence.
- **Workspace states**: no folder chosen = home folder; chosen and reachable =
  that folder; chosen but unavailable at startup = file and shell tools are
  refused (no fallback to home) until the folder returns or another is chosen.
  When it returns on its own, `workspace-changed` is broadcast like any other
  change. The Flows view shows the unavailable folder by name, records no
  approval for it, and starts no run until it is back.
- **Imported Claude Skills reach a run only on opt-in.** Interactive chat
  offers enabled skills; a flow card does only when its tool list names
  `load_claude_skill`; remote chat-platform runs and subagents never do. A
  pinned skill's full text is added only to agent runs started in chat
  (`pinnedSkills`); a flow card lists it with the other skills and reads it
  only if it calls `load_claude_skill`. A
  skill's declared `allowed-tools` narrows the run whether it was loaded
  (directly or by a step of a replayed workflow skill, which also limits that
  replay's later steps), pinned (in a chat run), or is already in the
  history being resumed.
  A stored list that cannot be read leaves only the skill tools, and a
  declared name only ever matches a real tool name or alias.
  Hidden characters (invisible, direction and control marks) are removed from
  a skill body before the model reads it, loaded or pinned, and the import
  review says how many it held.
- **Replayed workflow skills obey the card's limits.** A saved workflow
  *skill* (`workflow_invoke_skill`) replays its steps through `executeTool`
  with the run's permissions, so a step the card could not call directly
  (outside its tools, switched off) is refused. Replay has no confirmation
  gate, so it also fails closed: any step whose tool is in `DANGEROUS_TOOLS`,
  is MCP-routed, or is a recursion/subagent tool is refused
  (`kind: "forbidden_step_tool"`). The same rules apply when the skill is
  saved, and every replayed or refused step leaves its own audit row. A
  replay ends with its run: no step starts once the run is stopped or its Flow
  run is over (`kind: "aborted"`), and `executeTool` starts no call of any
  tool whose run signal has already fired.
- **Advance approvals cover routine commands only.** "Approve all shell",
  "also approve this command" and a user policy's `allowed_shell_prefixes`
  match a short list of routine commands (`shell-approvals.ts`: `git status`,
  `git log`, `cargo test`, `npm run <script>`, `ls`, …) written without shell
  syntax, environment prefixes, option forms that run other programs, or
  paths outside the workspace, with no working folder outside it. A git
  command is routine only when `git` and its subcommand are written plainly
  (no quotes, escapes, `-C`, `-c`, `--no-pager` or prefixes), which is the one
  spelling the native side recognises as a reading git command; both sides
  are tested against `src-tauri/shell-git-fixture.json`. Reading git commands
  run by `run_shell` get the git tools' fixed settings and environment (no
  lazy fetch of missing objects, no network protocols, no ssh, credential,
  editor or askpass programs; help pages shown by `man` only, with no HTML
  pages to open in a browser), plus inert values for the fsmonitor, pager,
  hooks, filter, text conversion, external diff, help viewer, browser,
  trailer command, remote upload/receive-pack
  and signing settings of the repository's own and per-worktree config; external diff and text
  conversion are switched off, git is told not to look inside submodules'
  working files (their config is not overridden; this reduces the risk from a
  submodule's own settings without removing it, so approve only git commands
  you trust), inherited `GIT_*` variables are
  dropped and the system config is ignored. When the repository's config
  cannot be listed in full (it fails, or is larger than 1 MiB) the command is
  refused instead of run with fewer protections, and such a command takes no
  `PATH`, `HOME`, `XDG_CONFIG_HOME` or `GIT_*` variables. The user's own
  signing setup is kept. The native side reads the words of the line's first
  command as `sh` passes them (quotes, escapes and line continuations
  removed, redirections left out) and refuses one that would bring submodules
  back in, however it is approved: an `--ignore-submodules` value other than
  `all` or `dirty` (only `all` with `--submodule=diff`, which gets `all`),
  `--no-ignore-submodules`, `--recurse-submodules`, `git describe
  --dirty`/`--broken`, any of them abbreviated, or a word the shell completes
  from a variable, a substitution or a file pattern whose written start
  already names one.
  A request for a help page (`git help …`, `git --help …`, or any
  `git <command> --help`, which git runs as `git help <command>` and hands
  to a viewer program) counts as a reading git command on the native side,
  whatever command it asks about, and is never routine: it always asks, and
  runs as written with the settings above. On a reading line a later one is
  refused, like a reading subcommand, outside the work tree the line started
  in or after the line changed one of the variables named below.
  Words after `--` are paths, except in `git stash list`, which hands every
  word on to `git log` and gets the same protective options. A line starts
  with a plain reading git command only when its first two words, split on
  spaces and tabs after any blank lines, are `git` and a reading subcommand
  (three for `git stash list` and `git worktree list`); the subcommand may
  be followed directly by `;`, `&`, `|`, `<`, `>`, a parenthesis or a new
  line, which end the first command, and the protective options go before
  that. On such a line
  every git the shell starts by the name `git` (the first one too, and any
  after `;`, `&&` or `|`, in a subshell, a substitution, a condition or a
  loop, quoted or escaped) is checked again on the words it really gets, with
  variables, substitutions and file patterns filled in: a reading subcommand
  gets the same protective options and is refused when those words would
  look inside submodules, when it runs in a folder outside the work tree the
  line started in (another folder of that work tree is fine; a submodule,
  another repository or worktree, the git folder or no repository is not),
  or when the line changed `PATH`, `HOME`, `XDG_CONFIG_HOME` or a `GIT_*`
  variable before it; a git with an option before its subcommand (`-C`,
  `-c`, `--git-dir`, …) is refused, except `--no-pager`, `-P`,
  `--no-optional-locks`, `--literal-pathspecs`, `--noglob-pathspecs` and
  `--no-replace-objects`, which only switch something off and are passed on;
  other git subcommands run as written. The check's own shell functions are
  defined again each time it runs, and the folder and variables it saved at
  the line's start are read-only, so a line cannot change them. A git the
  line starts another way (`command git`, `exec git`, a path to git, or
  through another program such as `env`, `xargs` or `sh -c`), or after the
  line changes what `git` or a shell builtin means (`unset`, a function or
  alias named `git`, `hash`, `enable`, or a function named after a builtin
  such as `command`), is not checked again and only keeps the line's
  environment above. A line that does not start with a plain reading git
  command gets none of this. `git stash list` with an option
  that shows changes is refused: no pathspec can leave a file out there
  (`git log -g --first-parent -p refs/stash` shows the same and does). Options
  that enter submodules make a command
  non-routine, and so do `git describe --dirty`/`--broken`, which check each
  submodule with its own config, `git log --full-diff`/`--follow`, `git show`
  and `git diff` with options that add every ref or the index (`--all`,
  `--tags`, `--indexed-objects`, …), pattern characters in a git path (not in
  an option's value), and searches that follow links while walking folders
  (`rg -L`, `grep -R`/`-S`/`-O`). `git_commit` runs under the same
  overrides. Remembering stores the command form
  (`git log`), never the first word alone. "Allow remaining routine actions
  for this task" never covers code, project scripts, launching an app,
  screen captures, irreversible tools or requests to sites the user did not
  name. Once a call that can change files
  (a file tool, code, an MCP tool or a non-routine command) runs with no
  person approving it (approve-all writes, "allow remaining actions", a
  policy, an unattended Flow card, in any run or subagent),
  commands that run project code are not covered by any advance approval in
  that project until a person allows each one again (`project-changes.ts`,
  kept across restarts for the 64 projects most recently changed this way and
  shared by every window: each check reads the stored record afresh); a Flow card's verify command follows the same rule.
- **Research-budget nudge.** After 10 successful external research calls
  (`web_search` / `web_fetch` / `read_pdf` only — local fs reads excluded
  so codebase exploration isn't punished) without any write, the agent loop
  injects a one-time system reminder telling the model to stop researching
  and produce the deliverable via `write_file` / `edit_file` / `multi_edit`.
  Fires only when the card has a write tool in scope; mutex'd with the
  consecutive-tool-error stop hint to avoid contradictory messages.

## Adding a tool

For tools outside the path-sandbox model (web, OS-native, code intel, etc.) put them in the relevant `agent/` module (e.g. `agent/web.rs`, `agent/code.rs`) w/o `validate_for_*` calls — but still mark dangerous behavior `dangerous: true` in the tool registry, which is what puts a tool in `DANGEROUS_TOOLS`. For task-queue–like long-running infrastructure, use a separate module (`task_queue.rs`, `ask_user.rs`) and expose Tauri commands.

1. Implement the logic in the appropriate `src-tauri/src/agent/*.rs` module. Use `validate_for_read` / `validate_for_write` to get a resolved, checked `PathBuf`. Return `Result<MyResult, String>` where the error string is `err_string(ToolError::…)`.
2. Add a Tauri command wrapper in `src-tauri/src/commands/agent.rs`:
   ```rust
   #[tauri::command]
   async fn agent_my_tool(arg: String) -> Result<agent::MyResult, String> {
       agent::my_tool(arg).await
   }
   ```
   And register it in the `generate_handler!` list in `src-tauri/src/lib.rs::run()`.
3. Add to `src/lib/tauri-api.ts`:
   ```ts
   agentMyTool: (arg: string) => invoke<MyResult>("agent_my_tool", { arg }),
   ```
4. Add a descriptor to `TOOL_REGISTRY` in `src/lib/agent-loop/tool-registry.ts`: its JSON Schema, its handler (which calls the `tauri-api.ts` entry) and its classification fields. The `TOOLS` array (`tools.ts`), the dispatcher in `dispatch.ts` and the classifier sets are derived from the registry, and the registry-consistency test pins those sets.
5. If it needs confirmation, set `dangerous: true` and a `risk` rule in the descriptor.
6. Add to `ALL_TOOL_NAMES` in `src/components/AgentSettingsPanel.tsx` so the allowlist panel shows it.
7. Optionally add to one or more presets in `src/lib/agent-presets.ts`.

## Adding a preset

Edit `src/lib/agent-presets.ts`. Built-in presets are the `BUILTIN_PRESETS` list. Custom presets are saved with `builtIn: false` and persist to `localStorage["agent.presets.custom"]`.

```ts
{
  id: "myapp",
  name: "MyApp",
  description: "Focused on X",
  systemPromptOverride: "You are an agent that...",
  allowedTools: ["read_file", "list_dir", "run_shell"],
}
```

Empty `allowedTools` adds no limit of its own: chat then uses the agent allowlist (empty there means all tools), and a subagent keeps its parent's list. Tools switched off in Skills & Tools stay off either way. The preset's `systemPromptOverride` replaces the default rules section but env info (workspace, OS, tool list) is always appended.

## Tunables

`src/lib/agent-loop/` (`ollama-client.ts`, `runner.ts`, `runner-helpers.ts`, `dispatch.ts`, `subagent.ts`) and `src/lib/workflow/runner.ts`:

| Constant | Default | What |
|---|---|---|
| `OLLAMA_BASE` | `http://127.0.0.1:11434` | Ollama URL |
| `DEFAULT_MAX_ITERATIONS` | 80 | Loop budget (the `agent_max_iterations` setting can set 5–400) |
| `MAX_CONSECUTIVE_TOOL_ERRORS` | 5 | Trip "stop retrying, report" hint |
| `RESEARCH_NUDGE_THRESHOLD` | 10 | External research calls without writes → one-time nudge |
| `DEDUPE_HISTORY` | 3 | How many earlier turns' calls are compared for repeat detection |
| `STALL_SAME_PATH_LIMIT` | 6 | `read_file` repeat-cap before stall hint |
| `RETRY_MAX` | 2 | Ollama retry count |
| `RETRY_BACKOFF_MS` | 500 | Initial backoff (multiplied by attempt+1) |
| `OLLAMA_CONNECT_TIMEOUT_MS` | 300 000 | Longest wait for an Ollama reply to start |
| `OLLAMA_IDLE_TIMEOUT_MS` | 120 000 | Longest gap between streamed lines before the request is aborted |
| `TOOL_CALL_CEILING_MS` | 900 000 | Longest one tool call may run before it returns `kind: "timeout"` (dispatch.ts) |
| `MAX_SUBAGENT_DEPTH` | 3 | Recursion cap for `spawn_subagent` |
| `HANDOFF_OUTPUT_CAP` | 65 536 | Workflow card→card output cap (surrogate-safe) |
| `RECORD_OUTPUT_CAP` | 6 144 | Workflow run-record per-card output cap |

`src-tauri/src/agent/`, `src-tauri/src/task_queue.rs` and `src-tauri/src/ask_user.rs`:

| Constant | Default | What |
|---|---|---|
| `MAX_READ_BYTES` | 65 536 | Per-`read_file` cap |
| `MAX_SHELL_OUTPUT` | 32 768 | stdout/stderr cap each |
| `SHELL_TIMEOUT_DEFAULT_SECS` | 30 | Per-shell timeout when the call sets none (`SHELL_TIMEOUT_MAX_SECS`, 600, is the most it may ask for) |
| `MAX_PATH_LEN` | 4096 | Path length cap |
| `MAX_WRITE_BYTES` | 1 048 576 | `write_file` + `edit_file` cap |
| `MAX_LIST_ENTRIES` | 500 | `list_dir` cap |
| `MAX_SEARCH_HITS` | 200 | `search_files` hit cap |
| `MAX_SEARCH_FILES_SCANNED` | 2000 | `search_files` walk cap |
| `WEB_FETCH_MAX_BYTES` | 1 048 576 | Response body cap for `web_fetch` + `http_request` |
| `WEB_FETCH_TIMEOUT_SECS` | 15 | Default timeout for web tools |
| `APPLESCRIPT_TIMEOUT_SECS` | 30 | Per-script timeout |
| `APPLESCRIPT_MAX_SCRIPT_BYTES` | 16 384 | Script-source cap |
| `MAX_CONCURRENT_TASKS` | 32 | Most task_queue tasks running at once |
| `ASK_TIMEOUT_SECS` | 600 | `ask_user` wait timeout (10 min) |
