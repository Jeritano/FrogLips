# Changelog

All notable changes to Froglips are documented in this file. Format loosely follows [Keep a Changelog](https://keepachangelog.com).

Each section describes its release as it shipped; the [User Guide](docs/USER_GUIDE.md) and the other docs describe the app as it is now.

## [Unreleased]

## [0.14.46] — 2026-12-31

### Added

- **Tests before the agent finishes.** When the agent changed code in a chat and
  says it is done, Froglips runs the project's own tests, with your approval as
  for any command. If they fail, the agent has to fix the code, three times at
  most; if they still fail or cannot run, a note under the answer says so. It
  also names test files changed after a failure. On by default; switch it off in
  Agent settings.

### Fixed

- **MLX models no longer run out of memory after many long chats.** The model
  server keeps past chats to answer the next message sooner, but kept to its
  limit only while two replies overlapped. The limit now always holds, and is at
  most half of the memory the loaded model leaves free.
- **Very large MLX models no longer crash on long texts.** When a model leaves
  little memory free, Froglips has it read in smaller steps. A 99 GB model on a
  128 GB Mac failed at 32,000 tokens and now reads 127,000.
- When a window opens, its automatic focus no longer takes the cursor away from
  where you moved it in that moment.

## [0.14.45] — 2026-12-30

### Added

- **More models run in MLX.** Froglips now also uses mlx-vlm, for model types
  mlx-lm does not know, such as Muse Glimmer. You still pick one thing, MLX; the
  app finds the right server and runs it behind the same lock.
- The **Thinking** menu works for MLX models that offer thinking levels.
- **Remove refusals** works on models that run in mlx-vlm.

### Changed

- **Remove refusals** finds more than one way a model refuses, also the ones that
  only show while it thinks, and leaves what ordinary requests need alone. In a
  packed model it changes only the few values it has to, so the copy stays closer
  to the original.

### Fixed

- Models downloaded with a newer Hugging Face library show their real size, and
  removing one frees its disk space.

## [0.14.44] — 2026-12-30

### Added

- **Remove refusals.** The model library can make a copy of a Hugging Face model
  that no longer turns requests down ("abliteration"). It runs on this Mac, leaves
  the original alone, and shows how many test requests the model refused before
  and how many the copy refuses.

- **Folders commands may write to.** Agent settings has a list where you add
  folders the agent's commands may write to besides the usual ones.
- A command you approve can use disks and disk images, the clipboard and app
  settings when it says so in the approval window, for example to build a `.dmg`.
  With Full access on it needs no answer.

### Changed

- **How far a command may write now depends on who let it run.** One you allowed
  writes anywhere except protected places and app and tool settings in your home
  folder. One nobody was asked about writes in the workspace, temporary folders,
  package caches and the folders you added. With Full access on, only the
  protected places are refused. A refused write says why and what to do.
- What a command starts stops when the command ends. A server that has to keep
  running goes in a background task; one you approved runs until it ends or is
  cancelled, any other stops after 10 minutes.
- Commands in the sandbox start about 0.2 seconds sooner.
- Commands get caches of their own for npm, uv, Deno, Homebrew, Playwright and
  similar tools, so packages download again the first time.

### Security

- **Sandboxed commands** can no longer mount disks over protected folders, change
  settings through the settings service, read the clipboard or use the macOS
  permissions you gave Froglips. They also can't stop or look into other
  programs, or outlive their command.
- Commands no longer reach debuggers, browser DevTools and Jupyter servers your
  own programs have open (allowed with Full access), Hammerspoon, SketchyBar and
  MacVim, or the ports of the servers Froglips uses.
- Programs and files named by your shell startup files and git settings, and
  caches that programs outside the sandbox run code from, are protected.
- **Approvals.** A window that covers a request holds its answer back, keys and
  clicks given too early do not count, and hidden characters in what you are
  asked about show as marks. Undo names the change it reverts, `kill_process` the
  program it stops, and typing and clicking in the browser the page.
- **Servers on this Mac.** Before Froglips sends anything to Ollama, a custom
  backend, a remote MCP server or a chat or mail server on this Mac, it checks
  which program is listening.
- **MCP.** A local server can get its secrets as private files instead of in its
  environment, and its first start says that it has the macOS permissions you gave
  Froglips.
- **Network.** A proxy address that can't be read fails the request instead of
  going around the proxy, and redirects are followed only where they may lead.
- **Messaging.** Matrix rooms count as direct chats only while they are private
  to you and the bot, and each sender has a history of their own.
- **Document search** no longer returns stored text of files the agent may not
  read.
- Updates, screenshots and code formatting work in folders of the app's own that
  commands can't change.
- Releases are built from the committed source only, from nothing an earlier
  build left behind.

### Fixed

- **An answer cut off by your next message is saved**, ahead of that message.
- Coming back to a chat while its agent works no longer shows old words.
- The X on a Flow card deletes the card.
- Escape and a click outside close the chat menu, the main menu and the export
  menu.
- Running the setup wizard again no longer brings it back at the next start.
- The command palette's theme command works more than once.
- The Table page drops old messages and never lists another table's results.
- A delete button you clicked once is no longer still armed when you come back to
  its page.
- A document collection indexed again no longer keeps its **Stale** mark, and the
  search box no longer offers a deleted collection.
- Flow cards and auto-routes can use the built-in engine's models, and a route
  answers on the engine that has its model loaded.
- The Flow editor's "Next run" stays right while the editor is open.
- A chat channel's setup page no longer shows another channel's state for a moment.
- Agent mode turned on by the first-run setup is still on after a restart.
- "Saved to" no longer appears in another chat, and a wrapped code block stays
  wrapped.
- Wrap, Save and Copy on code blocks work in Roundtable.
- The approval window calls a chat by its current name instead of "New chat".
- A scheduled workflow run that was due just as the app quit is made up for at
  the next start instead of being lost.
- When one person sends two emails, each answer goes to its own email.
- An email inside another email is never opened, however it is nested.
- Two messages in a row from you no longer break MLX and built-in models that
  expect a question and an answer in turns.

### Internal

- Clippy now refuses `unwrap()` and `expect()` outside tests, and `unsafe`
  without a note on why it is sound. The places that broke the first rule return
  an error instead, or say why they cannot fail.
- A test fails when a command that takes an approval does not check it before it
  acts, and when a new agent or MCP command has neither an approval nor a stated
  reason to need none.
- `ollama list`, used when Ollama's server is not running, is stopped after five
  seconds without signalling a process number that may have been reused.
- The license check allows the NCSA license for `libfuzzer-sys`, so it passes
  again.
- One page (`docs/REVIEWS-2026-06.md`) replaces five documents from the reviews
  of June 2026.
- The longest functions (the agent loop, the chat window, message list, app
  shell, sending a message, the Flow editor, MCP settings, several panels, the
  app's start and folder indexing) are split into pieces of their own, and the
  chat's rarely used panels load after it.
- CI also runs for `release/` branches, and `main` only takes a commit whose
  `version-sync`, `frontend` and `supply-chain-advisory` checks have passed.

## [0.14.43] — 2026-12-29

### Added

- **Full access.** A menu in the chat bar lets the agent work without asking,
  for one project or everywhere. It still asks before it deletes for good, sends
  something out in your name, spends money, or clicks and types in other apps.
  It is off until you turn it on, and says the risk first: a web page or file
  can trick a model, and Froglips cannot see what a program does once it runs.
- **Context size per model**, up to the model's own maximum (1M tokens where the
  model supports it). Until now a model on this Mac was held to 64K. A larger
  size takes more memory and time; Froglips says so and leaves it to you.
- **Thinking level per model** for Ollama models that can think: off, low, or
  any other level the model offers.

### Changed

- Shell lines that only read inside the workspace, such as
  `cd src && grep -rn x . | head`, no longer ask. They run without the ability
  to write files or use the network.
- With Full access on, the agent's delete tool moves things to the Trash.

### Fixed

- **A tool call the model wrote wrongly ended the whole run.** The model is now
  told what was wrong and tries again.
- **The Allow button could stay locked** in an approval window whose text was
  wider than the window.
- The context meter showed a cloud model's maximum instead of the size in use.
- Checking which model fits a message, and saving memories, could make Ollama
  load the same model again with another context size.
- A long conversation no longer runs into a time limit while a model on this Mac
  is still reading it.

### Security

- Control characters hidden in a web page's links no longer reach the text of the
  page (RUSTSEC-2026-0736, published on 2026-12-29).

## [0.14.42] — 2026-12-25

Every source file was read from start to end, and nearly all of the faults found
are fixed here. The list below holds the ones you can notice. This release also
contains everything listed under 0.14.41, which was not published on its own.

Covered by automated tests only, not tried by hand: the messaging channels
against live accounts, closing and reopening the main window, and the size of
the Quick Prompt window.

### Fixed

- **Updating from inside the app.** The update files of 0.14.37 to 0.14.40 held
  hidden extra files that made the updater stop while unpacking. The files of
  this release hold none.
- **Long replies slowed the window down.** A finished part of a reply is now
  drawn once instead of again with every new word. In a test with a 200 KB reply
  the window was busy for 3 seconds instead of 36.
- **Export wrote no file** although it said it had. It now asks where to save
  and shows the path, or the error.
- **The microphone could stay open** after dictation ended by itself.
- **Scheduled Flow cards got lost** when they were due while the main window was
  closed; they now stay due until it is open. A new or edited daily or weekly
  card no longer runs at once for a time that has already passed.
- **Messages older than a year disappeared** from chats without a new message in
  the last day. They stay now, and those moved out earlier are put back.
- **Unticking one tool** in the agent settings left only that tool on.
- **A message sent to a running agent** could be lost, and a run that stalled
  halfway could start again from the beginning.
- **Switching chats** no longer leaves the wrong chat busy, sends a message to
  the chat that is open instead of the one it was written in, or drops
  conversation settings made before the first message.
- **Stop** works while a custom server has not answered yet and during the
  Ollama cloud sign-in, and a Stop pressed before a reply starts is kept.
- **Errors inside a reply** from Ollama or a custom server are shown. They were
  saved as if the answer were complete.
- Regenerate, Edit and Retry keep attached pictures.
- Two quick clicks no longer delete a roundtable, a saved outcome or a route by
  accident: they ask for a second click.

**Agent**

- Output of long commands keeps its start and its end, a command is no longer
  stopped for printing more than 32 KB, and one that runs out of time returns
  what it had printed.
- Text files over 512 KB can be read, files with Windows line endings can be
  patched, and file search accepts patterns such as `**/*.ts`.
- The warning about dangerous commands no longer appears when a word such as
  "shutdown" is only being searched for, and ordinary text with emoji, colour
  codes or number columns is no longer flagged as hidden text.
- Undo says so when a change was too large to keep a copy of.
- Copying a file onto itself no longer empties it.
- Clipboard and notification texts keep accents and other alphabets.
- Deny rules of a project's `.froglips/policy.json` also hold in subfolders with
  a policy of their own.

**Models and servers**

- Custom servers may stay silent for up to 180 seconds and take up to an hour in
  all; before, a reply was cut after 180 seconds. An address that ends in `/v1`
  works.
- MCP servers: a large reply no longer hangs the call, an expired remote session
  is opened again, and a slow first start is no longer cut off after 15 seconds.
- Unfinished GGUF downloads can be continued after a restart, for 14 days.
- Knowledge: a file pattern relative to the folder matches, and a folder that
  can't be read no longer empties its collection.
- Messaging: channels keep trying after a failed start, a Discord channel says
  why the bot was refused, and long Discord replies wait out the rate limit.
- Many smaller faults in the model library, comparison, roundtable, routing and
  settings pages.

**Data**

- A database that is only locked or can't be read at the moment is no longer set
  aside as damaged.
- Backups and exports include messages that had been moved out of their chats,
  and an export keeps pins, tags and forks.
- A chat deleted shortly before quitting stays deleted.

### Changed

- Closing the main window while another Froglips window exists hides it; the menu
  bar icon or the Dock brings it back.
- Titles and searches may be 200 characters long in every alphabet.
- **Copy and close** is the new name of the Quick Prompt button that said "Open
  in main app". It never opened the main window.

## [0.14.41] — not published

The parts left out of the check for 0.14.40 were tried as well: dictation,
screen control, connecting an MCP server, the built-in engine and a drag from
Finder. The last two worked; the faults found in the others are fixed here. The
built-in engine was tried with a very small test model, not with a full-size one.

### Added

- **Built-in engine in the model list.** Downloaded Hugging Face models that the
  built-in engine can run have their own group in the model dropdown. Before,
  such a model could only be started from the setup wizard, and not again after
  a restart.
- The Dock icon bounces once when the agent needs an answer while you are in
  another app.

### Fixed

- **Dictation kept only the last sentence.** After each pause the words said
  before it disappeared. All of them stay now. Editing the text while it listens
  no longer adds the words heard so far a second time.
- **Screen control sent clicks and keys to the wrong place.** Allowing a step put
  Froglips in front, so typed text could go to Froglips. It now gives the screen
  back to the app that was in front before, and never types into itself.
- **A shortcut left its modifier key held.** After the agent pressed ⌘A, its next
  click counted as a ⌘-click and typed text as shortcuts.
- Screenshots without the Screen Recording permission say which permission is
  missing and where to turn it on, instead of an error code.
- The approval window calls a tool of an MCP server an outside tool that Froglips
  cannot check. It said that every such tool "matches a known destructive
  pattern". It still needs your explicit yes.
- GGUF files: the button that saves one is called **Save file**, and the texts say
  that the file is for other programs. They said it was for the built-in engine,
  which cannot open GGUF files. **Get in Ollama** is the way to use one.
- Smaller texts: dropping a picture with no model started, the tool list in the
  agent settings, and the button while an MCP server connects.

## [0.14.40] — 2026-12-25

The agent can build and try out a whole project: a new `.env` file, web apps on
your Mac, programs that use your Ollama models, and opening the result for you.
Each of these asks you every time, whatever else you approved.

The pages, buttons and tools were also gone through one by one, and the faults
found are fixed below. Not part of that check: screen control, dictation,
connecting an MCP server, the built-in engine, and a real drag from Finder.

### Added

- **Open what it built.** The agent can show you a finished file, page or local
  web app: pages open in your browser, pictures and PDFs in Preview, sound and
  video in QuickTime Player, text in your text editor. Folders, programs and
  other types are only shown in Finder, never opened.
- **New `.env` files.** The agent can create a project's `.env` settings file
  where there is none. It still never reads, changes or replaces one that is
  already there, and undo does not cover the new one.
- **Web apps on your Mac.** `web_fetch` and the browser tool can open
  `http://localhost:PORT`. The app's own model servers and the usual ports of
  databases and remote logins stay closed, and so does the rest of your local
  network.
- **Programs that use Ollama.** A command, code or background task may use your
  Ollama models when you allow it for that call. Ollama has no read-only mode,
  so such a program could also change or delete models; the request says so.

### Changed

- The **Coder** preset can start web apps in the background, look at them in the
  hidden browser and offer to open the result for you.
- **Flows ask before they start.** When you run a Flow whose cards may use tools
  they are not set to use without asking, one window lists those tools and
  allows them for that run only. Before, the run stopped with an error.
  "Test this card" asks the same way. Scheduled runs still refuse such tools.
- A Flow written for "your question" has a box for that question in the same
  window.
- The app starts with the model you used last. The quick prompt (⇧⌘L) uses it
  too when no model is running.
- Copy, Regenerate, Edit, Fork and Pin are in a row under each message, so the
  text has the full width. Pin says where the text is remembered in words.
- The MCP browser searches the whole official registry, shows more on request,
  and names the values a server needs before you connect. PulseMCP is gone: it
  shut down the service the app used.
- Replies, agent runs and Flows keep going while the window is hidden.

### Fixed

- Background tasks were stopped after 30 seconds. They now run until they end,
  you or the agent stop them, or the app quits, for up to 12 hours, so a
  development server the agent starts stays up.
- Commands the agent started no longer keep running after you quit the app.

Chat:

- Files dragged from Finder onto the message box were ignored. They are attached
  now, and a file dropped beside the box no longer does anything.
- Large photos were refused; they are now made smaller. iPhone photos (HEIC) can
  be attached. A PDF or program file was pasted as unreadable text; the app now
  says it can't be attached.
- **Open in new window** showed an error instead of the chat.
- A message sent while the model was stopped was lost.
- Changing from one of your own servers to another model kept the old one.
- **Stop** threw away what the agent had already written.
- In a low window the welcome page pushed the message box out of view, and long
  model names pushed the buttons beside them out of the window.

Agent:

- Agents, Flows and subagents on cloud models and your own servers kept only
  about 8,000 tokens of a conversation. They now use what the model reports, up
  to 131,072, and 32,768 when it reports nothing.
- Screenshots went to models that cannot see pictures, which made them fail.
- Clicks in the hidden browser wait for the page they open.

Other pages:

- The MCP window hid its tabs and **+ Add manually**, so no server could be
  added by hand.
- Knowledge, Memories, forks, diagnostics, setup, routes and other windows had
  buttons and fields without any styling, and some text was cut off.
- The Table warned about losing changes when there were none.
- The setup wizard gave an install command for MLX that Homebrew's Python
  refuses.
- The guided tour started on top of the setup wizard.
- Cloud models were listed with a size of a few hundred bytes.
- Dropping a folder on the Knowledge page did nothing. It has a **Choose
  folder…** button instead.
- When the Knowledge page can't index a folder because it is outside the
  agent's workspace, it says what to do.

## [0.14.39] — 2026-12-25

Pages keep working when you leave them, the agent saves files where you expect,
and the model search shows what Hugging Face and Ollama really offer.

### Added

- **Hugging Face search with the site's own filters**: format, size, task, app,
  version type, license, language, access, inference provider, publisher, or any
  other tag. Hugging Face applies them, so the count is right and **Load more**
  goes on through all the results.
- **Get in Ollama** on the files of a GGUF model: Ollama downloads that version
  straight from Hugging Face, and you can chat with it or use it in agent mode.
  Files split into parts have no such button, because Ollama does not take them.
- **Find versions** on a model this Mac can't run as it is searches for its
  quantized versions.
- **Ollama search is live**: it searches ollama.com, models shared by its users
  included, with the site's ability filters and newest-first order.
  **Choose version** lists every version of a model with its size and context
  window, so a model that also runs in the cloud can now be downloaded too.
- A **Stop** button on model downloads.
- **Browser tools for the agent** (open a page, read it, click, fill in, take a
  screenshot) are now part of the released app. They were listed before but
  always answered that they were not in this build. They need Chrome or Chromium
  on your Mac, and reach public websites only.

### Fixed

- Every page keeps working when you leave it. A chat reply or agent run used to
  stop when you opened another page; now it carries on, a dot on Chat shows it
  is running, and a question it needs answered appears on whichever page you are
  on. An open flow, a card test, a half-filled form and an indexing result are
  still there when you return.
- A finished Table run is saved when it ends, not when you next open Table.
- A file the agent names without a folder is saved in the workspace, or in your
  home folder when none is chosen. Froglips opened from Finder used to look for
  it at the top of the disk, where nothing can be saved. The chat shows the full
  path of the file.
- Writing, moving or copying a file makes the folders that are missing on the way
  to it, and `make_dir` can make several levels at once.
- Shell commands start in your home folder when no workspace is chosen, and may
  be up to 16 KiB long (4 KiB before).
- In agent mode an empty reply no longer ends the run silently. The model is
  asked again up to twice, and then the chat says what happened.
- Small local models often get the format of a file-writing request wrong, or
  paste the file into the chat. In agent mode, when you name one new file and the
  reply holds its whole contents, Froglips now asks to write that file itself.
  You approve it as usual, and a file that already exists is never replaced this
  way.
- In other cases a model that pastes or only describes a file you asked for gets
  up to two reminders to write it. If none was written, the chat says so, and
  offers to save pasted code.
- An agent on a local model can write longer files in one go: the default reply
  limit went from 4,096 to up to 8,192 tokens, at most half the context window.
  Your own **Max tokens** setting still wins.
- A long file being written is no longer cut off after two minutes of silence,
  and after 30 seconds with nothing new the chat says the model is still working.
- The save button on code blocks opens a save dialog. It is labelled **Save**.
- Large model downloads no longer fail after 30 minutes, and the model library
  stays open when a download ends or a model is removed.
- A click outside an approval or a question from the model no longer answers it
  with "no"; use its buttons or Escape.
- After you refuse a request, the app no longer tells the model to try again.
- macOS no longer changes names you type in search and other one-line boxes
  (`bartowski` became `Bartowski`, which finds nothing).
- GGUF files kept in folders of a Hugging Face model are listed and can be
  downloaded.
- The Ollama list shows sizes, abilities and download counts again after a change
  to ollama.com.

## [0.14.38] — 2026-12-22

Security hardening release. The shell sandbox now refuses commands' writes to
far more of the places that programs outside it later run or load code from,
and simple reading commands you did not approve are kept to the workspace
(most of your home folder when none is set), the folders the system and
installed programs run and load from and a few files those programs need
(both lower the risk rather than remove it); undo covers folder deletes and
moves, and on a long request **Allow** in the approval window works only once
the whole request has been scrolled through with the trackpad, mouse or
keyboard. Read "What you will notice" before updating: the conversation
database is upgraded on first start and Froglips 0.14.37 and earlier cannot
open it afterwards, and Froglips' own connections no longer use a proxy from
macOS network settings.

### What is safer now

#### Agent shell and sandbox
- The sandbox now refuses writes from `run_shell` and `run_code` commands to
  many more of the places that programs outside it later run or load. This
  lowers the risk that a command plants code that runs outside the sandbox
  later, but does not remove it, so approve only commands you trust. Besides
  the startup files already protected, the list now covers zsh's startup
  files and compiled `.zwc` files in any folder, the folders your startup
  files put on `PATH` (apart from your home folder, the folders above it, the
  standard folders in it such as Documents, Downloads and Developer, relative
  entries such as `.`, and folders inside a project folder you chose as the
  workspace) and the files they source, git's included config files
  and hook and template folders, the whole Python user site,
  Homebrew's, `/usr/local`'s and MacPorts' folders (apart from their `var`
  data folders), `/Applications` and `~/Applications`, installed toolchains
  and version managers (rustup, nvm, pyenv, mise, Go, Bun, Deno, Java and
  others), program folders in your home folder such as `~/bin`, more editors'
  settings and extensions, Jupyter kernels and extensions, `gh` extensions,
  build-tool start files (Gradle, Maven, Ant, sbt, Leiningen), direnv's and
  mise's trust stores, and zsh's completion dumps, prompt caches and function
  folders.
- Links near the top of protected folders (up to two levels down, within a
  limit on how many entries are looked at) are followed: what such a link
  leads to is protected too (unless it is a broad folder such as your home
  folder, Documents or `~/.config`), and for a program in a program folder in
  your home folder, also the tool folder it is installed in and the code it
  loads. Targets inside a project folder you chose as the workspace stay
  writable.
- Apps Froglips starts (`open_app`, and the text editor and Preview that show
  citations and search hits) are looked up to their app bundle and started by
  that exact location, and only from places the sandbox write-protects, such
  as the system's folders, `/Applications`, `~/Applications` and Homebrew.
  VS Code's or Cursor's command-line tool, which is tried first for
  citations, runs only from a place the sandbox write-protects or your account
  cannot write.
- A local MCP server starts only when its own `PATH`, and its variables that
  choose where code or settings are loaded from (`NODE_PATH`, `PYTHONPATH`,
  `NODE_OPTIONS`, `BASH_ENV`, `OPENSSL_CONF`, git's and the package tools'
  variables and the like), name only places the sandbox write-protects or
  your account cannot write. Variables that set git configuration directly
  are refused.

#### File tools and undo
- The file tools refuse writes inside any folder git treats as a git
  directory, whatever its name, and any change that would turn a folder into
  one, also when several files of one call do it together.
- Undo now runs the file tools' write checks and the project policy on each
  entry it puts back, moves back or removes. This lowers the risk that an undo
  writes where a file tool would refuse to, but does not remove it.
- Deleting a folder is one undo entry that recreates it where it was (at most
  1000 files and folders inside it, files up to 4 MiB each and 32 MiB in all,
  no links or special files, and nothing the file tools' write checks refuse,
  such as a `.git` folder). A recursive delete that stops part way records
  what it removed, and undo writes back only that.
- A move is one undo entry: undo moves the entry back and restores the file
  (up to 4 MiB) or empty folder the move replaced. Results say when undo
  cannot bring something back.
- Files and folders that undo recreates come back with the permissions they
  had, minus any setuid, setgid or sticky bit. An undo that cannot happen yet
  keeps its entry so it can be tried again, and undo runs in the background,
  so the window stays responsive.
- `diff_files` compares two files and refuses folders.

#### Git and reading commands
- A plain reading command (`cat`, `head`, `grep`, `rg`, `ls`, `find`, `diff`
  and the like, written as one program and its arguments, with no pipes, `~`,
  variables, wildcards or other shell syntax) that you did not approve in the
  dialog reads only inside the workspace (when none is set, your home folder
  apart from its hidden files and folders and most of `~/Library`), in the
  folders the system and installed programs run and load from, its own
  program file, the temporary folder the agent's commands share, and the
  ignore files (`.gitignore` and the like) of the folders above the
  workspace; the sandbox refuses it credential files and protected settings,
  and a link inside the workspace lets it read nothing more. One you approve
  in the dialog also reads the paths it names itself.
  Background tasks and Flow verify commands count as approved only when you
  allowed them there. Like the rest of the sandbox, these read limits lower
  the risk rather than remove it.
- Under these rules `rg` still skips what your global git ignore file and
  ripgrep config tell it to skip.
- Plain reading git commands you were not asked about are kept from protected
  and credential files the same way, apart from git's own config files, which
  git reads to run.
- The git tools, and reading git commands run through the shell, refuse a
  repository whose git folder lies elsewhere, in a place the file tools may
  not read, unless it is the work tree's own (a real `.git` folder, or the
  git folder of a linked worktree or submodule that points back to the work
  tree; a `.git` link never counts), and one whose git folder takes its
  history (objects, refs and the like) from such a place through a link or
  an alternates file.

#### Approvals and confirmations
- The approval window shows the whole text of a write, edit or patch, however
  long (a very long one without colors, never cut short), and for a
  multi-part edit the replace-every-match setting of each edit that gives
  one.
- The window opens at the top of the request with **Deny** focused, and
  **Allow** works only after every scrolling part of the request has been
  scrolled to its end with the trackpad, mouse or keyboard; a scroll the page
  makes on its own does not count, and nothing inside the window scrolls by
  itself.
- Confirmations are drawn above every panel, so none can be hidden behind
  one.
- Launching an app (`open_app`) asks every time in chat; no per-task option,
  approve-all or policy entry covers it (a Flow card with auto-approve on runs
  it without asking). The window shows the app's location and who signed it
  before **Allow** works.
- A delete request says when undo can bring it back, and the result says
  whether it can.

#### Web and network
- Froglips' own connections, the updater included, use only the proxy set in
  the Privacy & safety panel; a proxy from macOS network settings or the
  environment is ignored, so with the field blank they go out directly and
  requests to this Mac stay on it. With a proxy set, requests to `localhost`,
  `127.0.0.1`, `::1` and `0.0.0.0` still go to this Mac directly. The Native
  engine's own downloader, which is used only while the field is blank,
  follows its own proxy settings.
- A web address is checked and sent in one spelling, its standard form; the
  native side refuses an address its own parser would read differently.
- A yes to an Ollama Cloud chat past the proxy covers only the proxy setting
  you were asked about; the setting is checked again after you answer.
- Dictation on a Mac that cannot recognise speech by itself sends the audio
  to Apple's speech service, a connection macOS makes outside the proxy.
  While a proxy is set it asks first (a yes lasts until Froglips quits or the
  proxy changes), it does not start while outbound connections are paused,
  and it stops when a proxy change no longer allows it.

#### Models and local model servers
- Commands the agent runs are refused direct connections to the ports of
  Froglips' model servers (Ollama's, and the MLX and llmpm servers' while they
  run) on any address, whether or not a proxy is set, and are refused writes
  to downloaded models and chat templates in the Ollama, Hugging Face, llmpm
  and Froglips model folders. This lowers the risk that a command changes a
  model or its template, but does not remove it.
- Froglips refuses to serve llmpm models whose settings name model code, now
  also in transformers' versioned config files and diffusers' pipeline
  settings, under every spelling macOS opens as the same name, and adapters
  that load a base model from outside their folder. llmpm models are served
  only while the macOS sandbox works.

#### Prompt and imported content
- One shared rule removes invisible characters (tag characters, zero-width
  and direction marks, invisible operators, soft hyphens, stray variation
  selectors) from imported Flow cards, imported conversations, an imported
  system prompt when you use it, recalled and saved memories, and skill text,
  before a model reads them. Marks a script needs, such as joiners in
  Arabic-script and Indic words, stay. Review screens mark each removed
  character, so you see what the model will read.
- Conversations brought in with **Import data**, and the summary a continued
  chat starts with, count as outside content: Auto memory holds facts from
  them for review, and a request to a site they name asks first.
- Chat-template role tokens are made inert also in the ids, names and
  arguments of earlier tool calls, in Compare runs that include the chat, and
  in the transcript each Roundtable seat receives. A tool call whose name is
  not text is dropped, and earlier tool calls are sent back with only the
  fields the API defines.
- The Auto memory extractor reads each exchange as JSON turns labelled user
  and assistant inside a fence, so text in a reply cannot add a turn of its
  own; this makes it harder for a reply to pass for something you said.
- A code block in a reply gets a language class only for a plain language
  name, and replies carry no other class of the app's.
- Name lookups (calculator names, code-block languages, cloud model tags, a
  skill's tool names, Flow scratchpad keys) match only their own entries, and
  the digest that stands in for trimmed chat history names only tools that
  exist.

#### Messaging
- Matrix and Mattermost server addresses are read with the same parser the
  requests use. Only https, or plain http to a loopback address such as
  `localhost`, is accepted, and an address with a user name, password, query
  or fragment is refused, also when settings are saved.
- Turning **Answer in group chats** off stops queued and running work from
  chats Froglips counts as group chats, and their replies are not sent.

#### Flows and skills
- The `remember`, `clipboard_set`, `workflow_save_skill` and
  `workflow_delete_skill` tools ask you on every call in a Flow run you start,
  with or without auto-approve, and run only on your **Allow**; no answer
  within 10 minutes counts as no. Scheduled runs do not offer them.
- Hidden characters in a card's instructions, system prompt, critic and branch
  prompts are removed on import and before a run.
- A Claude Skill's `allowed-tools` limit holds whatever it lists: a list that
  cannot be read allows only the skill tools, and a name matches only a real
  tool.

#### Storage and backups
- The upgrade, and a check at every start, remove search vectors left behind
  by deleted memories and document chunks.
- Model names stored with conversations, messages, checkpoints and speed
  samples, live or imported, are limited to 2048 bytes and may not hold
  control characters.
- An import is refused when one conversation's system prompt and system
  messages together pass the 1 MiB limit conversation settings have. Imports
  are checked in full before the database is locked, in time proportional to
  the file's size.
- Database backups, data exports, diagnostics bundles and saved Roundtable
  files are refused inside a git directory.

#### Release and updates
- The updater connects directly when no proxy is set in the Privacy & safety
  panel, ignoring system and environment proxies.
- The CI release workflow stops before building while any of the eight
  signing secrets it uses is stored as a repository or organization secret.

### What you will notice
- **The database upgrade is one-way.** The first start upgrades the
  conversation database; Froglips 0.14.37 and earlier cannot open it
  afterwards. If you may need to go back, use **Back up database** in
  Diagnostics before updating.
- **Froglips' own connections no longer use a proxy from macOS settings.**
  With the proxy field in the Privacy & safety panel blank, Froglips connects
  directly even if macOS network settings or the environment name a proxy. On
  a network that only lets traffic out through a proxy, enter it in that
  panel; the panel shows the one macOS uses.
  Programs Froglips starts, the agent's commands and the Native engine's own
  downloader still follow their own proxy settings while the field is blank.
- **More installs need your own terminal.** Many installs from the agent's
  shell now fail, among them `brew install`; global npm, pnpm, Bun and Deno
  installs (also into `~/.npm-global`); `go install`; `pip install --user`;
  `gem install --user-install` of packages with programs; installing Python
  packages outside a virtual environment, or Ruby gems outside the project's
  own gem folder, into a Python or Ruby that comes from Homebrew, a version
  manager (pyenv, rbenv, RVM, asdf, mise and the like) or conda's base
  environment; `--user` Jupyter kernel installs; first corepack downloads; new
  toolchains or version-manager versions; new apps; and model downloads into
  the shared Hugging Face cache. Run them in your terminal, or use the app's
  model downloads. A virtual environment in your project still works with a
  Python that is already installed, and a folder on `PATH` inside a project
  folder you chose as the workspace stays writable. The file tools now refuse
  changes in the same places, for example a new script in `~/bin`, and zsh's
  startup files (`.zshrc`, `.zprofile` and the like) are write-protected in
  every folder, the workspace included.
- **`ollama` no longer works from the agent's shell.** The sandbox refuses
  connections from `run_shell` commands to Ollama's port, so `ollama` commands
  and other requests to it fail there (a failed command whose error output
  names the port gets a note saying why); manage models in the app or in your
  own terminal.
- **Plain reading commands are mostly kept to the workspace**, apart from
  paths you approve in the dialog. A plain `cat`, `grep`, `ls` or similar
  command (one program and its arguments, with no pipes, `~`, variables,
  wildcards or other shell syntax) run under approve-all, a remembered
  command, the per-task option, a policy entry or a Flow card with
  auto-approve on reads only in the workspace (when none is set, your home
  folder apart from its hidden files and folders and most of `~/Library`), in
  the folders the system and installed programs run and load from and a few
  files those programs need, and a link inside the workspace lets it read
  nothing more.
  One that fails because a read was refused gets a note in its error output
  saying why. Name the path in a command you approve to read it.
- **Allow in the approval window waits on long requests.** The window opens at
  the top with **Deny** focused, and on a long request **Allow** stays off
  ("Scroll to the end to enable Allow") until it has been scrolled to the end
  with the trackpad, mouse or keyboard (Tab reaches the request). Long writes
  and edits are shown in full, so the window can be much longer than before.
- **Launching an app always asks** in chat and shows where the app is and who
  signed it. Only apps in places the sandbox write-protects start, such as the
  system's folders, `/Applications`, `~/Applications` and Homebrew; an app
  elsewhere, for example in Downloads or on a disk image, is refused with its
  location.
- **Flows:** the `remember`, `clipboard_set`, `workflow_save_skill` and
  `workflow_delete_skill` tools ask you on every call in runs you start, even
  with auto-approve; the tool picker marks them **asks you**. Scheduled runs no
  longer offer them at all.
- **Hidden characters are shown.** Importing a Flow names the cards they were
  removed from; the card editor shows them under the text box with **Remove
  them**; the Params, Memory and skill review panels mark them.
- **Undo says why.** When an undo does not happen, or happens only in part,
  the toolbar says why beside the Undo button. Folder deletes and moves can now
  be undone within the limits above.
- **Chat servers:** a Matrix or Mattermost address with a user name,
  password, `?` or `#` is refused; enter just the server address. Plain
  `http://` is accepted only for a loopback address such as `localhost`.
- **Dictation** may ask before sending audio to Apple's speech service while a
  proxy is set (**Dictate Anyway**).
- **Some MCP servers are refused.** A server whose own `PATH` or loader
  variables name a folder the agent's commands may write, a relative path, a
  `..` step or an empty `PATH` entry, or that sets git configuration through
  variables, is not started; the error names the variable (and the folder,
  when one is the reason).
- **llmpm:** adapters that load a base model from outside their folder are
  refused, and so are more models whose settings name model code; pick a GGUF
  build of the full model. When the macOS sandbox does not work, llmpm models
  are not served and the error says so.
- **Imports** are refused when a conversation's system prompt and system
  messages together pass 1 MiB, or a model name is too long or holds control
  characters. Facts from imported conversations wait in the Memory review
  queue.

### Notes
- The per-call approval remains the main safeguard. The sandbox limits what an
  approved command can change; package caches (Cargo, npm, pip, Gradle, Go and
  others) stay writable so builds work, so it does not make building an
  untrusted project safe; approve only commands you trust.
- Still not covered by the proxy: apps Froglips opens, and what the Privacy &
  safety panel lists: an Ollama service Froglips did not start, apps an
  AppleScript drives, dictation through Apple's speech service (which asks
  first), and, while the proxy runs on another machine, the agent's shell and
  code commands to servers on the proxy's port. Programs Froglips starts, such
  as local MCP servers, get the proxy settings but can ignore them and connect
  directly; Froglips asks before a local MCP server starts with the proxy on.
- Still macOS on Apple Silicon only.

## [0.14.37] — 2026-12-21

Security hardening release. The agent, its tools, the network path, MCP
servers, chat connectors and Flows are held to tighter rules, and several of
them now ask you first where they used to act on their own. Read "What you
will notice" before updating: the conversation database is upgraded on first
start and older versions cannot open it afterwards.

### What is safer now

#### Agent shell and git
- Commands from `run_shell` and `run_code` run only inside the macOS
  sandbox. Its rules deny them your keys, token stores, password managers,
  shell histories, browser data and Froglips' own data; writes to shell,
  editor and tool startup files (also where a linked dotfile really lives)
  and Python startup code; and your SSH agent, other programs' local sockets
  (tmux, screen, Docker), Apple Events, launching apps and scheduling cron or
  `at` jobs. This reduces the risk but does not remove it, so approve only
  commands you trust. If the sandbox cannot start, these tools stay off
  instead of running unprotected.
- Programs Froglips starts itself (Ollama, the MLX server, the Hugging Face
  CLI, llmpm, editors) are found by verified absolute path and started only
  from places the shell sandbox write-protects or your account cannot write;
  a copy in any other folder on `PATH` is skipped. They start with OpenSSL's
  config file and modules switched off.
- The git tools never start programs a repository names (hooks, filters,
  external diff, text conversion, fsmonitor, signing or credential helpers),
  and reading git commands run through the shell run with those settings
  switched off in the repository's own config. The git tools run git with no
  network and no other programs, and refuse a bare repository nested inside a
  project.
- Plain reading commands (one program and its arguments, with no pipes or
  other shell syntax) leave out credential files such as `.env` and `.npmrc`:
  `git diff`/`show`/`log` skip them, and `rg`, recursive `grep` and `diff`
  skip them while walking folders; a file named on the line itself is still
  read.
- `format_code` never runs project code: it reads project settings only as
  data, in its own sandbox with no network.

#### File tools
- Many more locations are protected: release signing keys, plaintext token
  stores (git, cargo, Hugging Face, cloud and database CLIs), password-manager
  data, shell histories, every common browser profile, and a long list of
  shell, editor, terminal and tool startup files. Anything inside a `.git`
  folder or a project's `.froglips` folder is write-protected.
- File names are compared the way macOS compares them (letter case, Unicode
  normalization, ignored characters), so another spelling of a protected name
  is protected too. A protected file reached through a link is protected where
  it really lives, and the links on the way to it are protected as well.
- File tools change exactly the file that was checked and approved. A change
  through a linked folder inside the workspace is refused and has to name the
  real place, so the approval shows where it lands. Folders that hold a
  protected location cannot be moved or removed.
- With no workspace chosen (or your home folder as the workspace), file tools,
  search, folder watches and document ingest leave out hidden folders in your
  home folder and most of `~/Library`. If the chosen workspace is unavailable
  at startup, file and shell tools are refused instead of falling back to your
  home folder, and the workspace cannot change while a run is using it.
- Web pages and PDFs are parsed in a short-lived helper process with memory,
  time and output limits and no file or network access.
- Citation chips show the real file they point to, ask once per file, and open
  only text and source files, in your text editor.

#### Approvals and confirmations
- One permission check covers every tool call in chat, subagents, replayed
  skills, Flow cards and remote messages. Tools and MCP servers switched off in
  Skills & Tools are never offered or run, whatever a preset or caller asks.
- The approval window shows everything a call runs with, in full: the whole
  command or script with its working folder, request headers and bodies, every
  MCP argument, and every file a multi-file write or patch touches. Hidden and
  text-direction characters are named, the window says which chat, Flow card
  or subagent asked, and requests queue one at a time.
- **Approve all this session: shell** and **Also approve … this session**
  cover routine commands only (`git status`, `ls`, `cargo test`,
  `npm run <script>`, …) run in the workspace, and remember that command form
  rather than every command with the same first word. After files in a project
  change without you approving each change, commands that run project code
  (`npm test`, `cargo build`, `make`) ask again in that project. This is
  remembered across restarts and in every window.
- Reading the clipboard with the `clipboard_get` tool now asks. The
  `clipboard_set` and `remember` tools ask every time in chat; neither
  approve-all nor the per-task option covers them. A Flow card with
  auto-approve on runs these three tools without asking when it lists them.
  `clipboard_get` does not return clipboard content a password manager marks
  as concealed. These rules cover the clipboard tools; a command
  you approve uses the clipboard like any other program, so approve only
  commands you trust.
- `http_request` and `call_api` calls with `PUT`, `PATCH` or `DELETE` always
  ask, even with session approvals on.
- Computer Use clicks, drags, scrolls, typing and key presses ask every time in
  chat, even with approve-all or the per-task option.
- Built-in tools receive only the arguments their schema declares. A tool call
  that has not finished after 15 minutes no longer holds up the run; the tool
  may still be finishing in the background.
- Agent questions (`ask_user`) open in their own dialog in the window that
  asked, with a notice not to type passwords, keys or codes there. Answers that
  look like a secret are masked in saved run state and the activity log.

#### Web and network egress
- Once a task has read your files, the clipboard, memories, search results or
  any web or tool output, a request to a site you did not name asks first and
  shows the full address. You can allow that site for the rest of the run.
  Remote messages refuse such requests, and Flow cards send them only to the
  sites listed in the card's editor, unless you allowed any site for that
  card.
- After a task holds content, a redirect to another site is reported to the
  agent instead of followed, and the browser tool stops a page from moving to
  another site before that site is contacted.
- One proxy-aware route carries outbound traffic: web tools, the browser tool
  (every connection Chrome makes is checked inside the app), cloud APIs,
  custom backends, remote MCP servers, model catalogs, chat connectors and the
  updater. Programs Froglips starts, such as the Ollama service and the Hugging
  Face downloader, get the proxy settings and use them only if they support
  them. The address check used by the web tools, the browser tool, custom
  backends and remote MCP servers now also covers short and hexadecimal IPv4
  spellings, IPv4 inside IPv6, carrier-grade NAT and reserved ranges. The app
  window itself can connect only to this Mac.
- With a proxy set, shell and code commands get the proxy and the sandbox
  refuses their connections to other machines, apart from connections to the
  proxy's port while the proxy runs on another machine. If the proxy choice
  cannot be read at startup, requests that would use it wait until you save a
  choice in the Privacy & safety panel. The panel lists what the proxy does
  not cover yet.
- Stored API keys and remote MCP tokens are tied to the address they were
  entered for; requests to any other address do not carry them. A saved API
  key is masked in redirect addresses and error messages.

#### MCP servers
- Before a server first starts or connects, Froglips asks in a native macOS
  dialog (Cancel is the default). The dialog shows the program, every argument
  and every variable, or the server's full address, with hidden and look-alike
  characters shown as codes and a value that is a single credential shown by
  kind, length and last four characters. You are asked again when any of these
  change.
- Variable values (tokens, keys) are kept in the macOS Keychain when it can be
  used, tied to the server's program, arguments and variables.
- The tool list a server sends is recorded at the first connection; if it
  changes later, its tools stay off until you review and accept the new list.
  Tool descriptions are kept out of the system prompt.
- A local server starts only from a copy of its program in a place the shell
  sandbox write-protects or your account cannot write. `npx`, `uvx`, `bunx`
  and `deno` keep the packages they fetch in Froglips' own data folder.
- Remote sign-in checks the authorization server, asks before signing in on a
  different site, and refuses a public server's sign-in addresses on your own
  machine or local network. Removing a server deletes every token and sign-in
  stored for it.

#### Messaging
- Chat connectors answer allowed senders only, and only in chats they count
  as direct messages unless you turn on group chats for a channel. On Matrix,
  use the bot only in a private room that just you and the bot are in.
- A reply goes only to the conversation an allowed sender opened. Links in
  replies are defanged, link previews are switched off and room-wide mentions
  are broken.
- Turning a channel off or removing a sender stops its running work and drops
  its queued messages. Connectors use the proxy and reconnect when it changes,
  and reads from chat servers are size-capped.
- Email is accepted only when your trusted mail server confirms the sender's
  domain, the message names your mailbox, it arrived within 30 minutes of
  being written, and it has not been run before. Mail that is not accepted is
  left unread.

#### Flows and subagents
- An imported Flow arrives switched off (no schedule, no auto-approve), and a
  card that was imported, or that the assistant wrote as part of a more
  capable Flow, does not run, and its model is not loaded, until you arm it.
- Auto-approved and scheduled cards run only in the folder they were approved
  for. An auto-approved card still refuses irreversible tools and calls the
  risk check marks destructive or piped from the network.
- A card's web requests are limited to the sites it lists from its
  instructions (shown in the card's editor; check that list) unless you allow
  any site for it. A card's verify command must be one line of visible
  text, is shown in full before you arm the card, and is checked like
  `run_shell`.
- Text passed between cards, stored for later cards or saved in skills reaches
  the model marked as data. A Flow's scratchpad and saved-skill tools act only
  on their own run.
- A subagent gets only the tools both it and its parent may use, and stops when
  the run that started it ends.
- Importing a Claude Skill shows you the skill (and what changed, for a
  re-import) before anything is saved. Hidden characters are removed before the
  model reads it, and a skill's `allowed-tools` limits the run.

#### Models
- An Ollama model counts as a cloud model unless Ollama or its stored model
  files show it runs on this Mac. A custom backend on another machine in your
  network counts as leaving the Mac.
- With a cloud model, your About You profile, recalled memories and indexed
  document excerpts are sent only if you switch them on in **Privacy & safety
  → Sharing with cloud models** (all off by default).
- Auto-route asks before moving a conversation that has stayed on this Mac to
  a cloud model, and does not send your message to the cloud just to pick a
  route. Compare sends only your prompt unless you tick to include the chat.
- The MLX server and `llmpm serve` run behind a per-launch guard on this Mac
  only, offline and inside the sandbox when it is available, and refuse models
  that ship their own Python code.
- Recalled memories, document excerpts, dropped files and tool results reach
  the model marked as data, with chat-template control tokens made inert. This
  helps the model; the approval rules are what stop an action.

#### Storage
- Deleted text is cleared from the database file, its search indexes and its
  write-ahead log. The search index holds visible messages only. Deleting a
  conversation also deletes its conversation-scoped memories and any archived
  copy of its messages.
- Backups are compacted and readable only by your account. Exports hold only
  what you can see in each chat. On import, memories wait for your approval and
  an imported system prompt waits in the conversation's **Params** panel.
- Settings are written readable only by your account. A damaged settings file
  is kept aside and recovered field by field instead of silently resetting.
- The diagnostics bundle carries only a summary of non-sensitive settings, and
  credential-shaped text is masked in logs and the activity log.

#### Release signing and updates
- Each updater signature records the release version. The updater refuses an
  update whose announced version differs from the signed one, or whose
  signature carries none.
- Release builds are made only from a clean, committed tree with the locked
  dependency list, and stop on any dependency audit failure. CI builds the app
  unsigned, signing material is given only to the steps that sign, and every
  workflow action is pinned to an exact commit.

### What you will notice
- **The database upgrade is one-way.** The first start upgrades the
  conversation database; Froglips 0.14.36 and earlier refuse to open it
  afterwards. If you may need to go back, use **Back up database** in
  Diagnostics before updating. The upgrade also clears the saved state of
  finished agent runs, removes memories left over from conversations you
  already deleted, and rebuilds the message search index once.
- **New confirmations:** requests to sites you did not name once a task has
  read local content (tick **Allow <site> for this run** to stop repeats);
  clipboard reads with `clipboard_get`; commands that run project code after
  unasked changes; moving a conversation to a cloud route; and Ollama Cloud
  chats while a proxy is set, unless the Ollama service Froglips started uses
  it. The `remember` and `clipboard_set` tools and Computer Use clicks and
  typing now ask every time in chat, even with approve-all or the per-task
  option.
- **Allow** stays inactive for a moment after a request appears, and on a long
  request until it has been scrolled to its end. "Allow all remaining actions
  for this task" is now **Allow remaining routine actions for this task** and
  covers routine calls only.
- **MCP servers ask once more.** Each server shows the new macOS dialog the
  first time it starts or connects. Servers saved by an older version are not
  started at launch until you start them once from Skills & Tools and allow
  them; Health shows a note meanwhile.
- **MCP packages download again.** Servers started through `npx`, `uvx`, `bunx`
  or `deno` keep their packages in Froglips' own folder, so the first start
  downloads them again (for `uvx`, also a Python), even if you have them
  installed.
- **Some MCP commands are refused.** A command whose program, or the code it
  loads, is in a folder the shell sandbox does not write-protect, such as
  `npx` installed with nvm, is refused with a message naming the file it
  found. Use a copy from Homebrew, the system folders or `~/.local/bin`.
- **MCP secrets move to the Keychain.** Variable values move out of
  settings.json on first start when the Keychain can store them. They are
  used only with the same program, arguments and variables; change those and
  you enter the values again.
- When a server's tool list changes, its row shows **tool list changed** and
  its tools stay off until you click **Accept and turn on**.
- Changing a custom backend's or remote MCP server's address drops its stored
  key or token; enter it again.
- Shell, code and AppleScript tools stay off if the sandbox cannot start (the
  reason is in Diagnostics). Installers that need to create or change a
  protected folder in your home folder, such as `~/.nvm` or `~/.oh-my-zsh`,
  need your own terminal.
- Without a chosen workspace (or with your home folder as the workspace), the
  agent's file tools, search, folder watches and document ingest skip hidden
  folders in your home folder and most of `~/Library`; choose such a folder as
  the workspace to work in it.
- `git_commit` does not run hooks and refuses when commits must be signed. Git
  results carry a note when a filter such as Git LFS was not run.
- `format_code` refuses Prettier configs written in JavaScript or using
  plugins; run prettier through `run_shell` instead.
- MLX and llmpm models that ship their own Python code are refused; pick
  another build of the model (a GGUF build for llmpm). After quitting Froglips
  or stopping the server, press **Serve** again before chatting with an llmpm
  model.
- Detached conversation windows can chat, run the agent and pick models; MCP
  servers, keys, other settings, llmpm installs, model deletions and updates
  are managed from the main window.
- With a cloud model, your profile, memories and document excerpts are no
  longer sent until you switch them on in Privacy & safety. Ollama models
  Froglips cannot place show as unconfirmed in the status line and in
  auto-route lists.
- Web tools use a proxy that looks names up (`socks5h://`, `http://`,
  `https://`) only if it is Tor or you confirm in the Privacy & safety panel
  that it cannot reach your local network. Saving a proxy restarts the Ollama
  service Froglips started and stops local MCP servers started before the
  change.
- **Flows:** imported Flows must be armed card by card. Cards with
  auto-approve or a schedule saved by an older version need one manual run (or
  **Approve for this folder**) before their schedule fires. An auto-approved
  card that runs shell commands or MCP tools runs only once you tick **Let it
  send requests to any site** for it. Verify commands must be a single line.
- **Email channel:** fill in the new **Trusted mail server** field (Gmail:
  `mx.google.com`); until then all incoming mail is ignored. Add aliases under
  **Also addressed as**. Outlook.com and Microsoft 365 are not supported yet,
  either as the sender's provider or as your mailbox.
- **Group chats are off by default** for Telegram, Matrix, Discord, Slack and
  Mattermost. Turn on **Answer in group chats** per channel; the bot then
  answers an allowed sender only when they @mention it, and everyone in the
  room can read the reply. Slack apps need `im:history` and the `message.im`
  event.
- Knowledge corpora indexed before filters were recorded show **filter not
  recorded** and are not refreshed automatically; ↻ asks which filter to use.
- A message saved by an older version names no site when you regenerate, retry
  or edit it, so a request from it may ask once.

### Notes
- A Flow card with auto-approve on still runs its shell commands and MCP tools
  without asking, as in earlier versions (apart from the calls it now refuses).
  Give such cards only the tools they need.
- The per-call approval remains the main safeguard; the sandbox and the
  request rules are a second layer behind it.
- Updates after this one must carry their version in the updater signature;
  the release script checks this before publishing.
- Still macOS on Apple Silicon only.

## [0.14.36] — 2026-12-20

Dependency security refresh. No feature changes. Six months of upstream
advisories had built up since v0.14.35; this clears them so CI (gated on
`cargo audit` and `npm audit`) and the release preflight's `cargo audit` step
are green again.

### Security
- **Rust: 58 RustSEC advisories → 0.** `cargo update` across the lockfile
  (lettre 0.11.2x: SMTP command/header injection, STARTTLS reply injection on
  the Email channel's reply path; rustls / rustls-webpki / webpki-roots:
  distrusted intermediates, ServerHello downgrade; serde_json: stack overflow on
  untrusted JSON; quinn, h2, url, cookie, crossbeam-epoch, quick-xml).
- **rusqlite 0.32 → 0.44** (bundled SQLite via libsqlite3-sys 0.41, fixes the
  C SQLite CVE in RUSTSEC-2026-0459). No code changes needed.
- **zip 8 → 9** for the diagnostics bundle writer.
- **zip 7.4 via candle-core is documented-ignored** in `src-tauri/.cargo/audit.toml`
  + `deny.toml`: candle 0.10 is pinned by mistralrs-core 0.8.1 (latest), builds
  zip with no features, and only reads archives by name — none of the
  extraction/AES/legacy-decoder advisories are reachable. Remove when mistralrs
  moves to candle ≥ 0.11.
- **npm: DOMPurify 3.4.5 → 3.5.1** (16 advisories), **KaTeX 0.17 → 0.19.1**,
  vite 7.3.8, vitest 4.1.12, plus `npm audit fix` (fast-uri, js-yaml, ws,
  postcss, esbuild, …). `npm audit`: 0.

### Changed
- **Unit tests run on jsdom instead of happy-dom.** DOMPurify ≥ 3.4.11 does
  realm checks that happy-dom fails, which made the sanitizer *look* broken in
  tests (javascript: links kept) while real browsers and jsdom were correct —
  that is why DOMPurify had been pinned since v0.14.17. Verified the shipped
  `renderMarkdown` in real Chromium: javascript: links stripped, link
  target/rel set, raw HTML escaped. `@types/node` is now an explicit dev dep.
- **MSRV-aware dependency resolution** (`src-tauri/.cargo/config.toml`):
  `cargo update` only picks crates our pinned Rust 1.96 can build.
- Tauri JS packages aligned with the Rust crates (`@tauri-apps/api` 2.13,
  plugin-dialog 2.9, plugin-process 2.4, plugin-updater 2.14, CLI 2.13.1) —
  the build refuses mismatched major.minor pairs.
- Release build: proc macros are no longer stripped (Xcode 27 could leave them
  unloadable, failing the build with "can't find crate for `tauri_macros`").
- `scripts/release.sh` only accepts an app bundle built by the current run with
  the matching version; a failed build could previously fall back to a stale
  bundle from an earlier release.
- `toktrie_hf_tokenizers` pinned to `=1.7.6` (native build): newer 1.x pulls
  tokenizers 0.23 without a regex backend and no longer compiles under
  mistralrs-core 0.8.1.
- Email channel TLS config uses an explicit aws-lc-rs provider (rustls
  deprecated the process-default builder); MCP stdio transport boxed
  (clippy `large_enum_variant`).

## [0.14.35] — 2026-06-26

### Fixed
- **New Ollama models now appear in the library browser.** The scraped catalogue
  (cloud + `ollama.com/library`, ~255 models) was truncated to a 200-entry cap
  applied AFTER merge, silently dropping the tail of the library — exactly where
  newer, less-popular models sort — so recent releases never showed. Raised the
  cap to 500 (memory/DoS bound only; the payload stays small). Note: the list is
  still cached in-memory for 10 minutes, so a brand-new model can lag up to that.

## [0.14.34] — 2026-06-26

Security review v3 fixes — two TS gate bypasses, a de-anonymization gap, and the
v0.14.33 parity regressions closed with SHARED helpers so the class stops
recurring.

### Security
- **Imported Flows can't run elevated tools auto-approved (H1).** `flowFromDoc`
  now stamps `needsReview:true` + `unattended:false` on every imported card — an
  imported/pasted Flow (more untrusted than chat) must be human-Armed before its
  `run_shell`/`write_file`/`http_request` cards run.
- **Repo-local policy can't auto-approve writes (H2).** The WRITE branch now
  applies the same `isRepoLocalPolicy` suppression the shell/dangerous branches
  already had, so a repo-shipped `allowed_write_paths` no longer skips the
  write-confirm modal.
- **Proxy toggle no longer leaks the real IP (M1).** The pinned-client cache key
  includes the proxy identity, so enabling Tor/SOCKS can't reuse a cached direct
  client for up to the 60s TTL.
- **`mcp_oauth_refresh` command removed (L5)** — it was ungated and had no
  frontend caller; refresh is handled internally on 401.
- **`list_processes` filters to the current uid (L6)**; memory keyword search
  reuses the correct LIKE-escape (L7); subagents don't inherit the parent's
  "remember shell prefix" callback (I2).

### Fixed (v0.14.33 parity regressions — now via shared helpers + tests)
- **File-write parent re-check now covers `edit_file`/`multi_edit`** (L1) via a
  single `reconfirm_parent_before_write` helper called at every write site.
- **Path normalization now on the LIVE TS enforcing path** (L2) —
  `normalizePolicyPath` mirrors Rust `lexically_normalize`; +unit test.
- **Boot orphan-reap bumps the generation** so a raced `start()` aborts cleanly
  instead of storing a killed child (L3).
- Task-queue reclaims a stuck-Pending slot (I1); parallel-prefetch stall
  behavior documented as best-effort (L9).

### Deferred (documented in code — bounded/UI, non-security)
L4 (OAuth AS consent-UI surfacing; AS already sourced from the resource's own
list), L8 (scheduler key-format on schedule-kind change), L10 (roundtable
auto-save editor snapshot), L11 (run-from-card pre-flight subset ordering).

## [0.14.33] — 2026-06-25

Fixes from review v2 — a regression I introduced in v0.14.30-32, several
incomplete fixes from that batch, two user-facing mediums, and regression tests.

### Fixed
- **Regression: Roundtable demo-seed could double-seed** (M1) — the StrictMode
  `useRef` guard added to WorkflowsPage in v0.14.32 was missing from the
  identical RoundtableView effect. Added.
- **Fence-defang now covers dash-omitted markers** (L5) — `---END UNTRUSTED
  CONTENT` / `END UNTRUSTED CONTENT---` are neutralized, not just the
  dash-on-both-ends form. +regression tests.
- **File-write parent re-check also enforces the protected-path denylist** (L2)
  — not just `within_workspace`, so a parent-symlink swap can't redirect a write
  toward `~/.ssh` on a $HOME workspace.
- **GGUF resume validates the Content-Range total**, not just the start (L33) —
  rejects a remote that shrank.
- **Stall-guard hint names the actual tool** for `read_files`/`read_pdf` (L17)
  instead of mislabeling them "search_files". +tests.
- **`model_metadata` validates its repo/model id** like its sibling commands (L34).
- **`browser_navigate` gained the destination-port policy + full landed-URL
  re-validation** (L6/L7) — parity with `web_fetch`/`http_request`.
- **Boot orphan-reap can't SIGKILL a just-started model** (M2) — gated on idle +
  serialized via the backend lock.
- **Two Settings fields (model-idle, agent turn-limit) now reflect saved values**
  (M3) — value-derived `key` remount.
- **Shell env-strip covers credential-pointer vars** (L4: KUBECONFIG,
  GOOGLE_APPLICATION_CREDENTIALS, DOCKER_CONFIG, CLOUDSDK_*, AZURE_*, …).
- **Policy auto-approve evaluates lexically-normalized paths** (L1) — a `..`
  can't satisfy an allow rule or dodge a deny rule. +tests.
- Memory `find_duplicate` falls through to the linear scan on a vec0 miss (L8);
  task-id seeding is per-thread-unique (L13); the MLX PID breadcrumb is written
  only after the start wins the generation re-check (L14); hard-delete prune logs
  its rowcount (L31); find-nav guards detached nodes (L25); deleting a card with
  its form open closes the form (L28); MCP env JSON must be an object (L29).
  Doc/code drift corrected (L30 policy trust marker, L32 gguf repo shape).

### Deferred (low / self-healing / needs larger change — documented in code)
L3 (run_code fd reuse, same-uid only), L9/L10 (RAG self-healing edges), L15
(spawn-serialization mutex), L16 (live MCP bearer, self-heals via 401), L18/L19
(prefetch + markdown-attr cosmetic), L21 (binding migration), L22 (handoff needs
a hasPredecessor flag), L23 (haltWhen on dry-runs), plus measure-first perf
micro-opts.

## [0.14.32] — 2026-06-25

Frontend/agent-loop correctness wave from the full review (the third batch).

### Fixed
- **Switching to a still-downloading model no longer kills the running one**
  (review M6) — the picker checks the download state before tearing down the
  active model, so a mistimed switch leaves your working model running.
- **Find-in-conversation can't crash the render** (review M5) — the highlight
  DOM splice now degrades to no-highlight if React reconciled the subtree mid-
  find, instead of throwing `NotFoundError`.
- **`await_subagents` rejects a 0/negative timeout** (review L20) — a finite
  non-positive value used to fire instantly and orphan subagents; it now falls
  back to the 600s default.
- **Stall guard covers `read_files`/`read_pdf`** (review L21) — chunk-thrashing
  those tools no longer evades the per-path read limit.
- **Chat router respects stickiness on keyword match** (review L23) and rejects
  mismatched-dimension prototype vectors (review L22) — a stale prototype from a
  previous embedding model can no longer score a bogus match or force an
  avoidable model switch.
- **Dashboard polling pauses when the window is hidden** (review L30) and its
  sortable headers are keyboard-operable with `aria-sort` (review L31).
- **MCP enable/disable toggle reads fresh state** (review L32) — rapid toggles no
  longer clobber each other from a stale snapshot.
- **Composer restore won't clobber new input** (review L28) — a failed warm-up
  only restores the old text if you haven't typed something new.
- **Roundtable demo-seed is StrictMode-safe** (review L34) and the two-local-
  models confirm only re-arms on a real model change, not every keystroke
  (review L35).

## [0.14.31] — 2026-06-25

Backend/data-correctness wave from the full review (the second batch).

### Fixed
- **Honor `hard_delete_archived`** (review M4). The setting was persisted but no
  code consumed it, so a privacy-conscious user who enabled it to purge old
  chats kept them forever. It now prunes archived rows older than the new
  `archive_retention_days` window (default 365) from the archive DB, atomically
  within the archive transaction. Default behavior is unchanged (archive-not-
  delete; opt-in only).
- **GGUF resume validates `Content-Range`** (review L17/L18). A 206 response that
  ignored our `Range` would append at the wrong offset and silently corrupt the
  download; the resume now verifies the server's start offset and discards the
  partial + restarts if it doesn't match.
- **Email auto-reply detection uses whole-token matching** (review L19). Senders
  like `academon@` / `bounceback.bob@` are no longer misclassified as automated
  and dropped (the old substring match flagged any address containing
  "daemon"/"bounce").
- **Task queue reserves its slot before spawning** (review L14) — a burst can no
  longer momentarily start more than the concurrency cap of child processes.
- **Workflow graph validation rejects duplicate card ids** (review L15) — two
  cards sharing an id used to collapse the scheduler's fire-tracking so only one
  fired.
- **API-key Keychain storage no longer downgrades when relocating config**
  (review L16). The Keychain kill-switch was tied to `FROGLIPS_SETTINGS_DIR`;
  it's now a dedicated test/opt-out path, so moving the config directory keeps
  keys in the Keychain.
- **Port-reclaim also catches a not-yet-listening orphan** (review L10) — the
  `lsof` probe dropped its LISTEN-only filter (still gated to real
  `mlx_lm.server` PIDs), covering an orphan stuck on its startup network call.
- **Reactivated-memory cache read logs instead of swallowing errors** (review
  L13). The MLX liveness probe kill path was reviewed and confirmed safe for the
  shipped threaded server (review M3, documented).

## [0.14.30] — 2026-06-25

Security-hardening wave from the full codebase review (web/SSRF + agent tools).

### Security
- **`http_request`/`call_api` no longer replay model headers or body across a
  cross-host redirect** (review L3). Custom auth headers (`X-Api-Key`,
  `X-Auth-Token`, etc. — not covered by the standard deny-list) and the request
  body are now sent only on a hop matching the original host and not downgraded
  https→http, so an open redirect to an attacker host can't harvest secrets.
- **Destination-port guard on all web egress** (review L2). `web_fetch`/
  `web_search` are restricted to standard web ports; `http_request`/`call_api`
  refuse well-known internal-service ports (ssh/db/cache/etc.). Stops the tools
  being used as a public-IP port scanner / protocol-confusion probe.
- **Untrusted-content fence can't be broken out of** (review M1). Body content
  containing the `BEGIN/END UNTRUSTED CONTENT` markers (or case/spacing
  variants) is now defanged before wrapping, so a web page / MCP result / shell
  output can't terminate the DATA fence early and smuggle post-fence
  instructions. Mirrors the existing TS-side protection.
- **Proxy egress fails closed** (review L9). If an anonymizing proxy is
  configured but its URL won't build, outbound requests now error instead of
  silently falling back to a direct connection that would leak the real IP.
- **`run_code` temp dir is verified self-owned and private** before use (review
  L7) — a pre-planted, foreign-owned, or group/world-writable
  `froglips-code-<pid>` dir is now rejected.
- **File-write parent re-check** (review L5). The write path re-canonicalizes the
  parent directory and re-confirms workspace containment immediately before
  writing, narrowing a parent-symlink swap window (the leaf was already
  O_NOFOLLOW/0600).

## [0.14.29] — 2026-06-24

Fixes from a full multi-agent codebase review (2 high + 1 medium).

### Fixed
- **The anonymizing proxy could not be enabled at all (high).** The
  `settings_set` key allowlist had drifted from the `Settings` struct and was
  missing `web_proxy`, `inference_permits`, and `backend_liveness_probe`, so
  every patch carrying them was rejected as "unknown settings key" and persisted
  nothing — the v0.14.23 Tor/SOCKS feature silently never saved (and the permit
  + liveness toggles reset on relaunch). Replaced the hand-maintained allowlist
  with a round-trip through `Settings` (unknown keys land in the serde-flatten
  `extra` catch-all), so the struct is now the single source of truth and a
  field can never silently drop again. Saving a proxy now both persists and
  activates it live.
- **File watcher could leak credential-file activity (high).** `watch_path`
  gated only the watch root, not individual events; a recursive watch under a
  broad root (e.g. `$HOME` when no workspace is set) streamed create/modify/
  delete events — path + timing — for `~/.ssh`, `~/.aws`, `~/.gnupg`, the secret
  store, etc. to the agent. The per-event callback now re-applies
  `is_protected_read_path` (as `search_files`/RAG already do) and uses the
  case-insensitive path comparator for correct APFS containment.
- **Model start/stop could stall up to ~2s during a restart storm (medium).**
  `start()` held the backend inner lock across `reclaim_mlx_port` (which spawns
  `lsof` and may wait for the socket to close), blocking concurrent stop/status
  IPC. The reclaim now runs with the lock released and re-validates the
  generation before storing, so a concurrent start/stop wins cleanly.

## [0.14.28] — 2026-06-23

### Fixed
- **MLX model "crashed repeatedly" false-failure** — an orphaned `mlx_lm.server`
  left holding the local MLX port (8080) by a prior app instance that exited
  uncleanly (force-quit, crash, or external `kill -9`, where `kill_on_drop`
  never fires) would block every subsequent model spawn from binding the port,
  so the watcher misreported a healthy model as crashed after 3 instant
  bind-failure restarts. The model itself was fine; a zombie was squatting the
  port. Now the backend reclaims the port before every spawn: it kills any
  orphaned `mlx_lm.server` found via a PID breadcrumb (`~/.local-llm-app/mlx.pid`,
  written on spawn / cleared on stop — survives an unclean exit) **and** via
  `lsof` on the port (catches pre-upgrade orphans), each verified to actually be
  an `mlx_lm.server` before SIGKILL so a recycled PID is never harmed. A boot
  pass also reaps a stale orphan at startup so it stops wasting model-sized RAM
  before you load anything.

## [0.14.27] — 2026-06-23

### Changed

- **Premium sweep finished** — the same visual language now covers the rest of
  the app: Flows (picker cards, CardForm header band + inputs, RunPanel, primary
  buttons), Table/Roundtable (seat cards + inputs), Skills & Tools (eyebrow
  section heads, accent tabs/chips, search glow), the Setup wizard (step cards +
  primary buttons), Knowledge (eyebrow titles, accent tab, search glow), and the
  Chat composer (focus glow) + send button. All via the `premium.css` override
  layer — tokens only, no JSX/logic changes.

## [0.14.26] — 2026-06-23

### Changed

- **Premium pass across the top panels** — Settings, Model Library, Dashboard,
  and the Memories sidebar now match the Privacy & safety panel's bar. A new
  `premium.css` layer (loaded last) elevates the shared per-panel classes: gradient header
  bands with bolder titles, unified elevated section cards (hairline border, large
  radius), uppercase eyebrow headings, focus-glow inputs, filled-accent primary
  buttons with a hover lift, solid-accent active segments, and card hover polish.
  No structural/logic changes — pure visual layer from the existing tokens.

## [0.14.25] — 2026-06-23

### Changed

- **Premium redesign of the Privacy & safety panel** — the new visual bar for
  the app. Header band with an accent icon chip + subtitle, content as elevated
  section cards with uppercase eyebrow headings, refined danger-dot lists,
  gradient trust banner, a mono proxy input with a focus glow, and a filled
  primary **Save** + outline **Test**. All from the existing design tokens
  (elevation, accent, radius ladder) — same patterns will roll out to the other
  panels.

## [0.14.24] — 2026-06-23

### Fixed

- **Proxy "Test" button gave no feedback.** The result line only rendered when a
  proxy was already saved + enabled, so clicking Test before saving (or with the
  field empty) did nothing. Test now ALWAYS reports: reachable, not reachable
  (with the fail-closed reminder), "no proxy saved — Save first", or an error —
  and shows a "Checking…" state while it probes.

## [0.14.23] — 2026-06-23

Optional anonymizing egress proxy (Tor/SOCKS) for outbound web calls.

### Added

- **Anonymizing egress proxy.** A new `web_proxy` setting (Privacy & safety
  panel) routes ALL of the app's outbound HTTP — web tools, cloud model APIs,
  HuggingFace pulls, MCP HTTP, the `hf` downloader, and the Ollama daemon's
  cloud egress — through a single proxy, typically Tor
  (`socks5h://127.0.0.1:9050`). Built on a centralized client factory
  (`net.rs`) so every reqwest client + relevant subprocess shares it.
  - **`socks5h`** resolves DNS at the proxy (no DNS leak).
  - **Loopback is never proxied** (`127.0.0.1`/`localhost`/`::1`) — local
    Ollama/MLX/llama.cpp backends keep working.
  - **Fail-closed**: with a proxy set, requests go through it or fail — there is
    no silent direct fallback (which would deanonymize). A malformed proxy URL
    is rejected at save time.
  - App-identifying `User-Agent`s ("Froglips/0.x") on the egress paths are
    replaced with a generic one.
  - The Privacy & safety panel shows live reachability and a Test button.

  **Honest scope:** this gives strong IP-level anonymity for the HTTP paths. It
  does NOT make you untraceable — authenticated cloud APIs still log your
  account + content, and the computer-use browser can leak via fingerprinting.
  For real privacy, keep inference local. Known v1 gaps (not yet proxied): the
  Tauri auto-updater's GitHub check and native (mistralrs) model downloads.

## [0.14.22] — 2026-06-22

No more corrupted model downloads from a double-download race.

### Fixed

- **Selecting/starting an MLX model while it was still downloading corrupted the
  pull.** The Model Library "Pull" runs `hf download`; selecting that model (or
  the picker auto-starting it) spawned `mlx_lm.server`, which started its *own*
  HuggingFace download of the same repo. The two writers raced the same
  `.incomplete` blobs and reset each other — a large pull could collapse from
  most-of-the-way-done back to almost nothing, then stall. Froglips now
  single-flights downloads per repo (a new download registry): a second pull is
  refused, and the backend refuses to launch `mlx_lm.server` for a repo that is
  still downloading (the picker shows "still downloading" instead of failing).
  Once the pull finishes, Start loads from the complete cache with no
  re-download.

## [0.14.21] — 2026-06-18

Chat toggles stop resetting when you leave Chat.

### Fixed

- **Agent mode (and Compare mode) turned themselves off when you navigated away
  from Chat.** The Chat view unmounts on navigation, and both toggles were
  local component state, so switching to Flows/Table and back reset them to off.
  They now persist (`localStorage`, like Auto-route) and survive navigation, app
  restart, and in-place model switches. The availability rule is bidirectional:
  each toggle drops to off (in-memory only) when the active model can't support
  it, and restores your saved choice the moment a capable / running model is
  active again — your intent is never erased by a transient dip. Compare mode
  also gained the missing availability guard so a saved "Compare on" no longer
  force-opens the multi-model surface (hiding the composer) when no model is
  running.

## [0.14.20] — 2026-06-18

Scheduled flows fire on any view, and the schedule editor stops over-promising.

### Fixed

- **Scheduled flows were silently dropped unless you were sitting on the Flows
  tab.** The `workflow-trigger` listener lived inside the Flows page, which
  unmounts when you switch to Chat/Table — so the Rust scheduler would emit a
  due trigger (and mark it fired) with nothing listening. The listener now lives
  at app scope (`ScheduledWorkflowRunner`), so a due flow runs regardless of
  which view is open. Same Arm/needs-review gate, model-coverage gate, and
  single-run guard as before.

### Changed

- **Honest scheduling note.** The schedule editor now states that scheduled
  flows run only while Froglips is open and the Mac is awake — there is no
  background service, so nothing fires if the app is quit or the machine is
  asleep. (True headless execution is not implemented; this sets the right
  expectation rather than implying a cron-style daemon.)

## [0.14.19] — 2026-06-17

Decluttered Flows + Table, and a draggable shell.

### Changed

- **Templates moved to a collapsible right rail.** Both Flows and Table used to
  open onto a wall of template cards with your own saved work pushed below the
  fold. The templates now live in a right-hand sidebar that scrolls on its own,
  drag-resizes by an inner-edge grab handle, and collapses to a thin reopen tab
  — width and open/closed persist per view. The middle column leads with *your*
  saved/ongoing Flows or roundtables.
- **4px app perimeter.** The window chrome gap around the whole UI tightened to a
  uniform 4px so the content fills the frame.
- **Resizable global nav.** The left sidebar (Flows/Chat/Table/… + conversation
  list) now has a drag handle on its outer edge; width persists. The collapse
  button is unchanged.

## [0.14.18] — 2026-06-18

Honesty + CI pass ahead of a wider launch.

### Changed

- **Messaging: Discord / Slack / Mattermost marked _beta_.** These connectors are
  implemented to the platform spec but have not yet been verified against a live
  server, so the UI now shows a "beta" badge + a caution banner rather than
  presenting them as fully proven. Telegram / Matrix / Email are unflagged
  (tested).

### Fixed (CI / dev)

- Playwright e2e suite stabilized and re-enabled as a blocking gate: the shared
  fixture suppresses the first-run tour overlay, and the plain-chat specs now
  mock the real `/api/chat` NDJSON path (ollama) instead of `/v1` SSE.

## [0.14.17] — 2026-06-17

Full-codebase security review remediation. A 9-agent adversarial review swept the
agent tool layer, IPC/approval-token boundary, MCP, settings/secrets, persistence,
backends, and frontend. The core was already strongly hardened (approval tokens,
MCP, frontend XSS, SQL injection, and SSRF all verified clean); these fixes close
the gaps it surfaced. Every fix was independently re-verified by a second pass.

### Fixed

- **AppleScript sandbox escape (High)** — `applescript_run` spawned `osascript`
  outside the Seatbelt cage and without env hardening, so an embedded
  `do shell script` could read `~/.ssh`, Keychains, and cookies that `run_shell`
  blocks. It now runs through the same sandbox-exec credential-deny profile +
  secret-stripped environment as the shell tools.
- **Saved-API keys leaked to the webview (High)** — `settings_get` returned
  `saved_apis` keys (GitHub PATs, etc.) in plaintext because the redaction layer
  masked `custom_backends` but not `saved_apis`. Now masked; the marker
  round-trips losslessly so saving doesn't erase the stored key.
- **Seatbelt absolute-path denies (Medium)** — the shell sandbox only denied
  `$HOME`-relative credential paths; it now also denies the absolute root stores
  (system Keychain, sudo state). `/etc` stays readable so builds keep working.
- **Custom-backend Keychain collision (Medium)** — a custom backend's `id` is used
  as a Keychain account; the validator now rejects an `id` containing `:` or named
  `openrouter` so it can't clobber another feature's namespaced secret.
- **Archive restore could orphan messages (Medium)** — restoring an archived
  conversation that was later deleted re-created the parent conversation from the
  snapshotted title instead of leaving orphaned / FK-violating message rows.
- **web_search result URLs unvalidated (Medium)** — search results (attacker-
  influenceable markup) are now filtered to safe http(s) public hosts before being
  surfaced to the model.
- **call_api key redaction (Low)** — now also redacts the common base64 echo of a
  reflected key, with a min-length guard against over-redaction.
- **GGUF download size ceiling (Low)** — a 256 GiB cap prevents a hostile endpoint
  (reached via redirect) from filling the disk.
- **Workspace-confinement consistency (Low)** — `within_workspace` now uses the
  same case-insensitive path comparison as the protected-path denylist.
- **Hardening (Low)** — `search_files` regex compilation is now size-capped;
  trailing-dot hostnames are normalized in the SSRF host check.

A second, deeper adversarial audit (12 security lenses → refutation voting →
completeness critic) then ran against the hardened tree and surfaced these,
each re-verified before fixing:

- **Remote-chat exfiltration / lethal trifecta (High)** — the messaging gateway's
  "read-only" remote tool set paired local file/git reads with **web egress**
  (`web_fetch`/`web_search`) in an **unattended** channel. A prompt-injection in a
  chat message (or in content the agent read) could read a local secret and POST
  it to an attacker URL with no human to veto. Web egress is removed from the
  remote allowlist — remote runs read local context and reply only to the
  allowlisted requester, with no arbitrary outbound channel. Remote runs are also
  confined to the configured workspace when one is set.
- **read_pdf decompression bomb (Medium)** — `read_pdf` slurped an uncapped file
  into `pdf-extract` (unbounded FlateDecode inflation) → a tiny malicious PDF
  could OOM the app. Now size-capped before read, like `read_file`/RAG ingest.
- **Diagnostics-bundle secret leak (Medium)** — the shareable bundle redacted only
  `settings.json`, not the bundled `app.log`/`crash.log`/`diag.log`; MCP server
  spawn args (which carry secrets positionally, e.g. `--token …`) were logged
  verbatim. Logs are now run through a plain-text secret redactor, and MCP args
  are redacted at the log site.
- **Hardening (Low)** — the runtime dir (`~/.local-llm-app`) is set to `0700` so
  rolling logs aren't readable by other local users; the MCP stderr drainer is
  now bounded per line (no unterminated-line OOM).

(Deferred: a DOMPurify patch-bump was reverted — it broke the sanitizer in test,
so the verified-clean 3.4.5 is kept pending a properly-tested upgrade.)

## [0.14.16] — 2026-06-17

Messaging-layer review remediation (round 2) — a focused full review of the
messaging gateway (core registry + all six connectors + frontend/settings). The
remote-run security boundary (accept-before-emit allowlist gate, read-only
safe-tools policy, deny-all unattended confirm, secrets kept in the Keychain or
a 0600 file, no-XSS rendering) was re-verified correct end-to-end; these fixes
close echo-loop, mail-storm, resilience, and hot-reload gaps in the connector
code.

### Fixed

- **Matrix / Mattermost echo loops (High)** — the bot's own-message suppression
  no longer depends on an optional, manually-typed user-id field. Matrix now uses
  the authoritative `/account/whoami` id; Mattermost fails closed (skips all
  messages) until it has resolved its own id, so a misconfigured channel can't
  loop the agent against itself.
- **Email auto-responder storm (High)** — inbound mail that looks
  machine-generated (`Auto-Submitted`, `List-Id`/`List-Unsubscribe`,
  `Precedence: bulk|list|junk|auto_reply`, `X-Auto-Response-Suppress`, or a
  no-reply/daemon sender) is now ignored, preventing an infinite reply ping-pong
  with an allowlisted autoresponder.
- **Email allowlist case-sensitivity (High)** — the From address and the
  allowlist are now compared case-insensitively, so a permitted sender is no
  longer silently dropped on a capitalization mismatch.
- **Allowlist hot-reload (Medium)** — editing a running channel's allowed-sender
  list (or token / connection fields) now takes effect immediately. The gateway
  fingerprints each channel's config and respawns the task on change instead of
  no-oping until a manual stop/start.
- **Reconnect backoff (Medium)** — all six connectors now use shared exponential
  backoff with jitter (1s→60s) instead of a flat retry, so an outage or a revoked
  token can't hammer (and get throttled/banned by) the platform endpoint. Telegram
  and Matrix no longer tight-loop on a missing `result` / absent `next_batch`.
- **Email duplicate processing (Medium)** — switched to stable IMAP UIDs (sequence
  numbers renumber on expunge) and now marks a message `\Seen` before handing it
  off, so a crash mid-handoff can't re-emit and re-reply to it.
- **Email SMTP timeout (Medium)** — the SMTP send path is now bounded (transport
  timeout + an outer `tokio::time::timeout`), matching the IMAP side.
- **Plaintext server URLs (Medium)** — Matrix homeserver and Mattermost server
  URLs reject `http://` to a non-localhost host (would send the bearer token in
  the clear / allow SSRF to internal services).
- **Port validation (Medium)** — the settings UI no longer coerces a bad email
  port to `0`, and the validator rejects `0` (`1..=65535`).
- **Discord zombie sockets (Low)** — a 90s read timeout detects a silent-but-open
  gateway socket; the reconnect loop also uses exponential backoff.
- **Slack enveloped frames (Low)** — non–Events-API envelopes (slash command /
  interactivity) are now traced instead of silently dropped after the ACK.
- **Enable-toggle errors (Low)** — a rejected channel-enable now surfaces the
  validator's reason instead of silently reverting.

## [0.14.15] — 2026-06-17

Messaging-gateway hardening — remediation of a full multi-agent codebase review
(45 agents; 24 findings confirmed, 13 false-positives dropped). The remote-run
security model (safe-tools allowlist, Computer-Use kill-switch, deny-all gate)
was independently verified correct; these fixes close robustness/leak/resilience
gaps in the new connector code.

### Fixed

- **Concurrent `start()` race (Critical)** — two near-simultaneous channel starts
  (e.g. a UI double-click) could orphan a tokio task `stop()` could never reach.
  The liveness check + status-insert + spawn + handle-insert now happen under a
  single registry lock (also fixes a transient stale "running" status).
- **Rate-limit map leak (High)** — per-sender windows were reset but never
  evicted; the map now sweeps expired entries so it can't grow unbounded.
- **Email IMAP hangs (High)** — TCP/TLS connect and every IMAP op (login/select/
  search/fetch/store) are now `tokio::time::timeout`-wrapped, so an unresponsive
  server can't stall the channel forever.
- **Silent inbound loss (High)** — the gateway hook now logs queued messages
  dropped on unmount instead of losing them silently.
- **Remote chat input is now fenced** as untrusted (`fenceUntrustedData`) before
  reaching the agent — closes a prompt-injection hygiene gap.
- WebSocket reads (Slack/Mattermost) gained a 60s read-timeout → reconnect;
  Discord heartbeat aborts a stale task before respawn + detects heartbeat death
  fast (no more ~45s blind window).
- Matrix `since` + Telegram `offset` cursors persist across restarts (no replay /
  reset-to-zero); shared HTTP clients reused instead of rebuilt per send.
- Added semantic validation for the `messaging` settings patch; memoized a
  MessagingView callback; trimmed unused brand-icon paths.

## [0.14.14] — 2026-06-16

### Added

- **Five more messaging channels — Matrix, Discord, Slack, Mattermost, Email** —
  joining Telegram. Each is a real connector:
  - **Matrix** — `/sync` long-poll (homeserver + access token).
  - **Discord** — bot gateway (WebSocket + intents; needs Message Content intent).
  - **Slack** — Socket Mode (app token + bot token).
  - **Mattermost** — WebSocket events (server URL + bot token).
  - **Email** — IMAP poll + SMTP send (host/port/user + password).
  All on rustls/pure-Rust deps (tokio-tungstenite, async-imap, lettre) — no C
  deps, notarization unaffected. Same safety model as Telegram: per-channel
  allowed-sender allowlist (fail-closed on empty) + per-sender rate limit + the
  read-only safe-tools remote run policy. Secrets per channel in the Keychain.

### Changed

- **Messaging rebuilt as a master-detail hub** (mirrors Hermes): a scrollable
  channel rail with **real brand logos** (simple-icons) + live status dots, beside
  a per-channel detail pane — header, status pills (Enabled/Ready/Gateway
  running), a "Get your credentials" section + setup-guide link, channel-specific
  fields, a safety note, an enable toggle, and Save changes. New
  `styles/messaging.css` + `lib/brand-icons.ts`.

> Note: Matrix/Mattermost/Email are HTTP/IMAP and well-exercised; Discord + Slack
> are WebSocket gateway protocols implemented to spec but not yet verified against
> live servers — they may need a tweak on first real connect.

## [0.14.12] — 2026-06-16

### Added

- **Messaging gateway — run the agent from Telegram (v1).** A new **Messaging**
  view connects Froglips to a Telegram bot: DM the bot and it runs the agent and
  replies. Background gateway long-polls Telegram (no public endpoint/tunnel
  needed), filters by an allowed-sender allowlist, and streams replies back.
  - Bot token stored in the macOS Keychain (`messaging:telegram`), never in
    settings or the renderer.
  - Other platforms (Discord, Slack, Signal, iMessage, email, SMS, Matrix) are
    listed as "coming soon".

### Safety

- Remote (chat) input is untrusted, and there's no desktop confirm modal over
  chat — so remote runs are **double-locked**: a read-only **safe-tools-only**
  allowlist (no shell/code/writes/Computer-Use/MCP/external-mutating calls) **and**
  an unattended deny-all confirmation. Runs are bounded (short iteration cap,
  rolling per-chat history) and serialized.
- The gateway **refuses to start with an empty allowed-sender list** (fail closed
  — an empty allowlist would let anyone who finds the bot drive the agent), plus
  a per-sender rate limit. The gateway runs only while Froglips is open.

### Fixed

- `computer_use_enabled` was missing from the settings-key allowlist, so the
  Computer Use toggle (v0.14.10) never persisted across restarts. Added it (and
  the new `messaging` key) to the allowlist.

## [0.14.11] — 2026-06-16

### Changed

- **Removed the delete control from the Skills library.** Imported skills can no
  longer be deleted from the UI — the per-row Delete button and its destructive
  confirm dialog are gone from both the Skills & Tools hub and the dedicated
  Claude Skills panel. Skills remain manageable via the enable/disable toggle.
  (Protects a populated library from accidental removal.)

## [0.14.10] — 2026-06-16

Computer Use — gated, vision-driven macOS desktop control. The agent can now SEE
the screen and drive the mouse + keyboard in a perceive→act loop, off by default
and wrapped in four independent safety gates.

### Added

- **Computer Use mode** (Settings → Agent → Computer Use; default OFF). When on,
  the agent gets a new tool family:
  - `cu_screenshot` — capture + downscale the screen and feed it back to the
    (vision) model as an image it can actually see. All other cu_* coordinates
    are in that screenshot's pixel space.
  - `cu_click` / `cu_move` / `cu_drag` / `cu_scroll` — pixel-accurate mouse
    control via CoreGraphics CGEvent (left/right/middle, single/double-click,
    interpolated drags, line scrolling).
  - `cu_type` / `cu_key` — type Unicode text and press shortcuts/special keys
    (`cmd+c`, `Return`, arrows, function keys, …).
  - `cu_cursor_position` — read-only cursor location (points + image pixels).
- A perceive→act operating guide is injected into the system prompt only while
  the mode is on, so the model takes a fresh screenshot before each action
  instead of clicking from stale coordinates.
- Inline Accessibility-permission status + a one-click "Grant Accessibility…"
  prompt in the Computer Use settings row.

### Safety

- Four independent gates, all required: the per-machine **opt-in** toggle (off by
  default), the existing **per-action confirmation modal** (every cu_* tool is
  dangerous; "Allow all this task" covers a multi-step flow), a **payload-bound
  Rust approval token** per action, and macOS **Accessibility (TCC)** — actions
  fail closed with guidance rather than silently no-op'ing when it isn't granted.
- Defense in depth: when the mode is off the cu_* tools are dropped from the
  advertised tool list AND hard-blocked at dispatch, so a hallucinated tool call
  can never reach the desktop.

## [0.14.9] — 2026-06-16

Full-codebase review remediation (3 waves: correctness/security/data-integrity,
performance, and a luxury UI pass) — zero criticals found; this hardens the edges
and lifts the look from "dev tool" to "premium".

### Fixed (correctness / security / data-integrity)

- `file_exists` now honors the read denylist + workspace confinement and fails
  closed (it was a no-approval existence/size oracle for protected paths).
- MCP stdin writes time out instead of stalling every RPC + the stop path when a
  server wedges; data-import routed through the single-writer lock; the inference
  permit gate gained an over-capacity guard; background loops bail on shutdown.
- Forking a conversation no longer copies hidden agent-checkpoint rows into the
  fork; the message full-text-search triggers gained the checkpoint guard with a
  one-time index repair (migration v32) — prevents a corruptible search index.
- Agent turn-limit / circuit-breaker notices now persist (they vanished on reload).

### Performance

- Streaming emits one IPC event per network chunk instead of per token.
- The Quick Prompt popover loads a lean stylesheet (render-blocking CSS 167 → 8 KB).
- KaTeX is lazy-loaded only when a message actually contains math (chat boot
  graph −250 KB for the common case).
- Composer + streaming render fewer times; smaller Rust hot-path costs in memory
  recall and RAG search.

### UI — premium pass

- A unified design system instead of a bypassed one: raw px font-sizes routed onto
  the type scale (so the UI-scale lever finally reaches every surface), one chat
  reading rhythm, theme-correct accents + elevation (no more wrong colors in light
  mode), frosted-glass overlays, a single pill style, and motion tokens.
- A real brand mark (in the hero, sidebar, and setup wizard), a display-size hero
  heading, a command-palette key-hint footer, a brighten-on-hover send button, and
  a subtle glyph in the assistant avatar.
- Fixed two visible defects: the selected compare-model chip label was invisible,
  and the landing card understated the toolkit ("46 tools" → derived from the real
  count).

## [0.14.8] — 2026-06-16

### Fixed

- **Advanced agent panel no longer clips its controls.** In a short window the
  Advanced agent settings (the full tool allowlist + dry-run + session
  approvals) overflowed past the bottom edge, so the last tools and the composer
  became unreachable. The panel is now height-capped and scrolls internally —
  every control + the message box stay reachable at any window size.
- **Workspace label clarified.** The agent's working folder is now labeled
  "Agent workspace" (in the toolbar chip and the settings panel) with a tooltip
  explaining it's the folder the agent reads/writes in — not the app or project
  identity — so a folder name like a prior project no longer looks like the app
  switched. Set… changes it; clearing it uses your home folder.

## [0.14.7] — 2026-06-16

### Added

- **Unified "Skills & Tools" hub** (replaces the "Tools" view) — one place to see
  and toggle everything the agent can use, modeled on a clean catalog layout:
  `Skills | Toolsets` tabs, a search box, category chips with live counts, and
  category-grouped rows with an on/off switch each.
  - **Skills**: your Claude Skills, now grouped by a `category` (read from
    SKILL.md frontmatter, default "General"), each with an enable/pin/view/delete
    + an Import button.
  - **Toolsets**: built-in agent tools grouped by category (Filesystem, Shell,
    Web, Code, macOS, …) with per-tool and per-category on/off, plus your MCP
    servers with an enable toggle, start/stop, and a browse/add-servers flow.
  - Turning a skill, tool, or MCP server off removes it from what the agent is
    offered (composes with the per-preset allowlist; the confirmation gate is
    unchanged). Everything defaults to on, so existing setups are unaffected.

## [0.14.6] — 2026-06-16

### Added

- **Nous Research Hermes models in the curated catalog** — Hermes 4.3 36B
  (uncensored hybrid-reasoning flagship), Hermes 3 8B, and Hermes 3 70B, with
  one-click install, RAM-fit badges, and capability flags (strong tool-calling,
  128k context). Hermes is registered as a known strong tool-caller.
- **Nous Portal one-click provider** — a preset in Settings → custom backends
  that pre-fills the OpenAI-compatible base URL
  (`https://inference-api.nousresearch.com`); add your Nous API key (stored in
  the Keychain) for hosted Hermes + 300+ models with tool use.

## [0.14.5] — 2026-06-15

Completes the improvement roadmap (waves 4–5: medium tier + big bets).

### New

- **Side-by-side model compare** — pick 2–3 models, send one prompt, watch each
  response stream in its own column (exploratory; never saved to the
  conversation). Reuses the normal per-backend clients and the inference
  admission gate (local serial / cloud parallel).
- **Hybrid RAG retrieval** — keyword (FTS5 bm25) + vector fused via Reciprocal
  Rank Fusion, so exact identifiers / error codes are no longer missed. Forward-
  only: existing corpora keep working and gain the keyword leg via a per-corpus
  "Rebuild hybrid index" button (no re-ingest required).
- **Resume an interrupted run** — if an agent run is cut off, the conversation
  offers a review-before-continue "Resume run" from its durable checkpoint
  (never auto-resumes; no silent cloud re-billing).
- **Model catalog** — a curated, RAM-aware one-click discovery tab in the model
  browser, with fit badges from your hardware profile.
- **Parallel Flows node** — fan out independent branches concurrently and
  collect the results.
- **Curated model discovery, System theme, in-chat find (Cmd+F), keyboard-
  shortcuts overlay (`?`), interface-scale control, Simple mode, and a one-time
  first-run tour.**

### Improved

- Ollama models discovered via the daemon HTTP API (`/api/tags`); true context-
  window + vision read from the backend (`/api/show`, HF config) instead of a
  name regex.
- Auto-retrieve indexed corpora in plain chat ("Use docs"); RAG corpora show a
  stale badge with one-click re-ingest.
- Flows: weekly / day-of-week scheduling with next-fire time; a run-output
  inspector; per-card stop + re-run.
- Global UI text-scaling (90–150%) that composes with the chat transcript-size
  setting; light-theme high-contrast; `prefers-reduced-transparency` fallback.
- Backend crash recovery is now actionable; backend auto-restart shows inline
  progress; mid-run steering (inject a message without aborting).
- Daemon-less embedder abstraction + fingerprint guard landed (the in-process
  candle model runner itself is staged for a follow-up).

### Notes

Still intentionally not built: an Intel/universal macOS build (Metal + mistralrs
make it infeasible without major rework — Froglips is Apple-Silicon only by
design). The in-process candle embedding runner is staged behind its abstraction.

## [0.14.4] — 2026-06-15

Improvement-roadmap remediation (3 waves, multi-agent verify-then-fix).

### First-run & onboarding

- **Fixed a first-run ship-blocker on the headline native backend.** The setup
  wizard's native-backend download called a CLI-only HuggingFace pull
  (`pull_hf_model` shells to `hf`/`huggingface-cli`), which a zero-install Mac
  doesn't have — so the recommended "install nothing" path hard-failed on step
  2. It now downloads + loads in-process via `nativeLoadModel`, and the native
  starter is `Qwen/Qwen2.5-1.5B-Instruct` (a checkpoint the mistralrs/candle
  loader can actually load) instead of an MLX-format quant that risked a load
  panic.
- Wizard leads with the zero-install native backend ("Start here — no install"),
  sets honest cold-load expectations (first load downloads + warms the model),
  shows an in-wizard hardware-fit warning, and offers an "I already have a model
  → chat" fast path.

### Chat

- **Reasoning models** (DeepSeek-R1 / Qwen3 / gpt-oss): chain-of-thought now
  renders in a collapsible "Thinking" disclosure above the answer instead of
  being dropped or dumped inline.
- **Progressive markdown while streaming** — the completed portion of a reply
  renders as formatted markdown (code blocks highlight live) as it streams; only
  the in-flight tail stays plain.
- Jump-to-latest pill when you've scrolled up mid-stream; code blocks gain
  Download + soft-wrap buttons; `update_plan` renders as a live pinned checklist.

### Agent

- Tool-confirmation modal now shows a **real unified diff** for file writes/edits
  and a **plain-English action summary** for every tool, with raw args demoted to
  a collapsible block.
- **"Trust this task"** per-run approval mode auto-approves the run's remaining
  normal-risk, allowlisted tools (irreversible tools always re-confirm; never
  persists across runs).
- One-click **Retry** on recoverable send failures; cold-model stalls
  **self-retry once** ("Warming up the model…") before erroring.
- The non-progress guard is now a real **circuit breaker** — a wedged run stops
  with a clear message instead of looping to the iteration cap (and burning
  cloud credits).
- Clarified that the agent's default file reach is the home folder (it always
  was — the UI mislabeled it "full filesystem").

### Models, RAG, Flows

- Capability badges (context / vision / tool-fitness / RAM headroom) in the model
  picker; MLX speculative-decode (draft model) and max-tokens exposed in Settings.
- Agent system prompt now lists available knowledge corpora (the search tool was
  uncallable without exact names); structure-aware chunking for new ingests; RAG
  search hits are click-to-open.
- Workflows **Run History** panel over persisted runs; scheduled-run completion
  notifications + an "app must be open" warning; per-card "Test this card" dry-run.

### Updates, reliability, a11y, perf

- **Auto-update is on by default** again (the gate that silently disabled it for
  every install is fixed) with a Settings toggle; failed checks are now surfaced
  instead of reported as "up to date".
- DB recovery/unavailable startup banner; health pill polls so it clears on
  recovery; "Open log folder" in Diagnostics; the diagnostics export is now a
  real `.zip` (secrets redacted); agent tool-failure rate feeds the health
  registry.
- WCAG-AA text contrast; ARIA names on Send/Stop and the command palette;
  `prefers-reduced-transparency` fallback; boot skeleton (no white flash);
  top-level error boundary persists to `diag.log`.
- Optimized `[profile.release]` (LTO + single codegen-unit + strip; panic=unwind
  kept so tool panics stay recoverable); `minimumSystemVersion` 13.0; a release
  preflight that fails on three-file version drift.

### Notes

Deferred big bets (tracked, not in this release): hybrid keyword+vector RAG with
re-chunk migration, resume-an-interrupted-run from checkpoint, global UI text
scaling, daemon-less embeddings, model-catalog browser, side-by-side compare.

## [0.14.3] — 2026-06-15

### Fixed

- **Chat messages no longer double-space after a reply finishes streaming.**
  While streaming, the assistant bubble renders plain text under
  `white-space: pre-wrap` (tight, correct). On completion it re-renders as
  marked-generated HTML — but the bubble still had `white-space: pre-wrap`, so
  the literal `\n` that marked leaves between block tags was rendered a *second*
  time on top of the `<br>` it already emits for soft breaks (`breaks: true`).
  Result: every line gained an extra blank line the moment thinking ended. The
  completed `.markdown` content now uses `white-space: normal`; the streaming
  bubble keeps `pre-wrap` via the more-specific `.streaming-plain` rule, so the
  live stream is unchanged. (`src/styles/chat.css`)

## [0.14.2] — 2026-06-14

### v0.14.0 re-review remediation (35 findings)
A focused re-review of the v0.14.0 architecture-remediation DELTA (the new code
the prior reviews never saw) found 36 issues; the critical (DB upgrade lockout)
shipped in 0.14.1. This release fixes the rest:

- **Correctness — agent checkpoint "shadow rows":** the durable per-iteration
  checkpoint rows (hidden from the chat view) no longer leak into the maintenance
  archive, FTS message search, or the sidebar search (all now filter `run_id IS
  NULL` like the conversation view).
- **sqlite-vec recall:** memory dedup + recall now apply the active-status filter
  the linear path used (vec0 indexed all statuses and filtered post-KNN); short
  vec0 results fall back to the linear scan so a crowded global index can't drop
  valid hits; RAG corpus scoping documented.
- **Cloud/OpenRouter agent backend:** vision (image) messages now deserialize on
  the tool-call path (`ChatMessage.content` accepts the OpenAI multi-content
  array); 5xx errors from the custom backend are retried (status-format match);
  the tool-call stream is byte-capped.
- **Inference gate:** a leaked subagent concurrency slot on spawn failure is
  released (try/finally); a custom backend pointed at localhost is now gated like
  any local backend (remote custom still bypasses) — fixed a real IPv6-loopback
  (`[::1]`) host-classification bug; the gate resolves the host from a settings
  registry, no call-site plumbing.
- **Resilience/ops:** the backend liveness probe no longer reloads settings
  (Keychain + file) every 2s; a leaked active-run counter is reset on main-window
  startup (was permanently blocking workspace changes after a renderer reload);
  maintenance ANALYZE runs under the write lock; the archive DELETE no longer
  re-scans the whole archive each pass.
- **Build:** the bundle-budget gate now measures render-blocking CSS (was JS-only,
  so the 151 KB App.css could leak unchecked); App.css preloaded on the main
  window (no FOUC).
- **Frontend:** `useSettingsField` keys its cache on selector identity; the
  detached-window param parser reuses the shared parser; LazyDerivedSet defers the
  ES2024 Set-combinator methods.

Two low-impact perf residuals deferred (documented): per-row vec0 catalog probes
during ingest (the safe cache needs cross-file invalidation hooks); a lean
quick.css split for the popover. Gates: cargo 372 native/no-default · clippy clean
both · tsc clean · vitest 920 · build + bundle-budget pass. Notarized + stapled.

## [0.14.1] — 2026-06-14

### Critical — fix DB lockout when upgrading from <= 0.13.x
The v0.14.0 migration folded `agent_audit::ensure_schema` into the ladder as rung
v20, which eagerly created an index on the `conv_id` column — but `conv_id` is only
added to a pre-existing table by the later v24/v25 rungs. On any DB created before
v0.14.0, rung v20 ran `CREATE INDEX … ON agent_audit(conv_id)` against a table that
did not yet have that column → "no such column: conv_id" → the migration aborted
and the database failed to open. Fresh installs were unaffected (the column is in
the CREATE TABLE body), which is why the build/smoke tests missed it. The two
`conv_id` indexes in `ensure_schema` are now guarded by `column_exists`, so an old
table skips them in v20 and the v24/v25 rung creates the column + index. Added a
regression test that ages a full schema back to the real pre-v0.14.0 shape and
re-runs the ladder. **Anyone who installed 0.14.0 and was locked out should update
to 0.14.1** (no data was lost — the migration rolled back atomically).

## [0.14.0] — 2026-06-14

### Architecture remediation — 10-phase refactor (44 review findings)
A master-architect review found 44 structural issues (3 high, 30 medium, 11 low;
no criticals). All were remediated as a sequenced, behavior-preserving, gate-green
program. Summary: `docs/REVIEWS-2026-06.md`.

**Maintainability / structure**
- **Single tool registry** — the 77 agent tools are defined once; the model schema,
  the dispatch table, every risk-classifier Set, dry-run tables, and flow allowlists
  all derive from it (a cross-layer test fails CI if the TS registry and the Rust
  command surface drift). Replaces ~10 hand-synced parallel layers.
- **Single security manifest** — protected paths, credential basenames, and the
  injection-token catalog live in one `security-manifest.json` consumed by both Rust
  and TS (was duplicated across 5+ hand-synced definitions). **Closed a real gap:**
  the Seatbelt sandbox now denies the credential set `run_shell` could previously
  read but `read_file` blocked (`~/.aws/credentials`, `~/.config/gh`, browser
  cookies, TCC, …) while keeping `~/.gitconfig`/`~/.npmrc`/`~/.aws/config` readable
  so builds don't break.
- **God-modules decomposed** — App.tsx, ChatWindow, dispatch.ts, runner.ts split into
  focused hooks/handlers (behavior-preserving extraction). Flow node types are now
  per-node handler modules + a registry instead of a switch + flat-config bag.
- **Central settings store** — one `SettingsProvider` (load once, subscribe once,
  selector hooks) replaces ~20 components each refetching the whole blob; settings.json
  is authoritative, localStorage demoted to a first-paint cache (split-brain removed).

**New capabilities**
- **DB/storage maintenance agent** — periodic, safe (archive-not-delete to a cold
  attached DB, incremental vacuum/WAL-checkpoint/FTS-optimize, consistent table caps);
  configurable; a Storage panel with "Optimize now" + confirm-gated "Reclaim disk".
- **sqlite-vec ANN** — RAG + memory vector search now use a vec0 index (was a full
  linear cosine scan) with a verbatim linear fallback; BLOB columns stay the source of
  truth. No new dylib / no notarization impact.
- **Cloud/OpenRouter agent backends** — custom + OpenRouter are now first-class
  agent-loop + Flows backends with streamed tool-calling (was content-only chat, with
  "cloud" faked via `:cloud` Ollama ids).

**Resilience / performance**
- Inference admission control (bounded local-slot concurrency; cloud bypasses),
  subagent concurrency budget, backend liveness probe (detects wedged-but-alive),
  a health/degradation registry surfaced as a UI pill, and durable per-iteration
  agent-run checkpointing.
- Migration ladder consolidated (one `user_version` authority); single-writer DB
  serialization.
- Build/startup: the lightweight Quick Prompt window's boot graph dropped ~68%
  (619KB→198KB); the 415KB markdown chunk split (marked/highlight/katex); an enforced
  bundle budget gates the release.

Behavior-preserving throughout. Deferred (documented, each mitigated): DAG Flows
engine, agent-run auto-recovery-on-reload, full per-run workspace threading,
approval-into-executeTool chokepoint, renderer privilege separation. Gates: cargo
364 (native/no-default) · clippy clean both · tsc clean · vitest 911 · build +
bundle-budget pass. Notarized + stapled.

## [0.13.14] — 2026-06-13

### Full-codebase review remediation (76 findings)
A multi-agent review (14 areas, every finding adversarially verified) surfaced 76
confirmed issues — no criticals or highs; 10 medium, 66 low — weighted toward
performance, correctness, and optimization since the security audit was already
done. 74 fixed, 2 deferred (cross-file boot-bundle lazy-loading). Summary:
`docs/REVIEWS-2026-06.md`. Highlights:

- **Correctness:** dry-run `edit_file`/`multi_edit` preview now mirrors the real
  Rust executor exactly ($-patterns, multi-match reject, literal first-occurrence)
  so the diff you review matches what gets written; `readLines` no longer drops
  already-complete earlier lines on a giant stream chunk; `keychain_get` now
  distinguishes `errSecItemNotFound` from a transient access failure (a denied
  prompt no longer silently presents the key as "absent"); `keychain_set` won't
  silently downgrade a key to the plaintext file on a recoverable Keychain error.
- **Security hardening:** `applescript_run` output is now injection-fenced like
  every other untrusted subprocess channel; `validate_read_src`/apply-patch commit
  re-canonicalize the parent to close a leaf/parent symlink-swap TOCTOU; MCP
  registry fetches are size-capped (no unbounded `.json()` on a hostile upstream);
  policy bare-token allow rules no longer match a basename anywhere in a nested path.
- **Performance:** `read_file` pagination seeks to the requested window instead of
  re-reading the whole file per page (was O(file×pages)); protected-path prefix
  sets cached once (no ~35 PathBuf allocations + home_dir syscalls per scanned
  entry in the search hot loop); the fs watcher debounce map is now bounded;
  RoundtableView caches parsed markdown; MoA proposers run with diverse params;
  katex no longer lands in the main boot bundle.
- **Robustness:** `agent_audit` trim is a contiguous primary-key range delete
  (keeps exactly the newest N) instead of a NOT-IN anti-join.

All gates green: tsc clean · vitest 846 · cargo test 327 (native) / 327
(no-default) · clippy clean (both feature sets). Notarized + stapled.

## [0.13.13] — 2026-06-13

### Security — the three audit residuals closed (A01/A10, A28, A16)
v0.13.12 left three items as deliberate trade-offs. All three are now resolved:

- **OS Seatbelt sandbox is now DEFAULT-ON (A01/A10).** Agent `run_shell` /
  `run_code` children run under `sandbox-exec` with a deny profile covering the
  credential set no build tool legitimately reads — `~/.ssh`, `~/.gnupg`,
  Keychains, browser cookies, Mail/Messages, and Froglips' own stores. Network and
  everything else (`~/.gitconfig`, `~/.npmrc`, `~/.aws`, project files) stay
  allowed so git/npm/aws builds are unaffected. A one-time startup probe means a
  malformed profile or a missing `sandbox-exec` silently falls back to unsandboxed
  rather than bricking the shell tool. Escape hatch: `FROGLIPS_NO_SHELL_SANDBOX=1`.
- **API keys now live in the macOS Keychain (A28).** The default secret backend
  moved from the 0600 `secrets.json` file to the login Keychain (in-process
  Security.framework, so the item ACL binds to the stable notarized Developer ID
  signature — the ad-hoc-resign ACL churn that drove the original file choice is
  gone). Existing file-stored keys auto-migrate into the Keychain on first read
  and the plaintext copy is purged. A Keychain failure transparently falls back to
  the 0600 file so a key is never lost. Escape hatch: `FROGLIPS_SECRETS_FILE=1`.
- **Supply-chain audit is a failing CI check (A16).** The production `cargo audit`
  and `npm audit` steps are blocking (red on any prod-dep advisory) on every push
  and PR — already shipped in 0.13.12's `ci.yml`. (Marking it a *required* status
  check in GitHub branch protection is a one-time repo-settings toggle the
  maintainer applies; it interacts with the direct-push release flow, so it's left
  to a deliberate manual decision rather than changed programmatically.)

## [0.13.12] — 2026-06-13

### Security & correctness — full audit remediation
A multi-agent deep audit (every finding adversarially re-verified) found 39
confirmed issues; all are now remediated (35 fixed, 3 mitigated, 1 accepted
by design). Summary: `docs/REVIEWS-2026-06.md`. Highlights:

- **Shell/code hardening:** spawned children now run with a cleared+allowlisted
  environment (no app-env leak), in their own process group with kill-the-group
  on timeout/cancel (backgrounded children no longer survive), and bounded by
  `RLIMIT_FSIZE`/no-core. `run_code` with a shell language now hits the same risk
  classifier as `run_shell`. (Full OS Seatbelt sandbox is available as an
  opt-in; not default, to avoid breaking legitimate builds.)
- **Approval gate:** `watch_path` / `stop_watch` / `task_cancel` were gated only
  in the UI — their Rust commands now require a payload-bound approval token,
  with a symmetry test + a TS tripwire so a future dangerous tool can't slip the
  binding.
- **apply_patch correctness:** refuses to apply a hunk to an ambiguous location
  (stale line number on repeated lines no longer rewrites the wrong region);
  rejects duplicate target paths; validates every target (incl. new files) before
  any write; writes the exact canonical path (no re-resolve TOCTOU).
- **Prompt-injection fencing** extended to every remaining untrusted-output path:
  `poll_watch`, `format_code`, native tool errors (`diff_files`/`kill_process`),
  `git` stderr, `list_processes`.
- **Web/SSRF:** `call_api` no longer re-sends the key over an http downgrade
  redirect; `copy_path` writes with `O_NOFOLLOW`; SSRF blocklist gains
  240/4 · 198.18/15 · 192.0.0/24; `browser_navigate` re-validates post-redirect.
- **Agent loop:** read-cache invalidated on any mutating-tool run (even a partial
  failure); a wall of denied calls now trips stop-and-report; re-read-after-write
  no longer flagged duplicate; abort pairs all remaining tool calls.
- **Flows:** scheduled runs pre-load the cards' models, gate against the correct
  workflow, silently skip an unreviewed flow, and the critic verify command is
  cancellable.
- **Ops/perf:** `agent_audit` self-trims; CI prod supply-chain audits are now
  blocking; Dashboard aggregations + HF model cards memoized;
  `read_file` pagination no longer splits a UTF-8 char.

## [0.13.11] — 2026-06-12

### Fixed
- **Agent stops at "let me fix that…" without doing anything.** When a model
  returns only a preamble ("I'll work on X:", "Let me continue with the fixes:")
  with no tool call — and has made zero tool calls all run — the loop used to
  accept that as the final answer and stop. Now it recognizes the narrate-
  without-acting stall (common once a long chat fills with the model's own no-op
  "I'm working on it" turns) and injects one firm "call the tool now, don't
  narrate" nudge, then continues — so the agent actually acts instead of just
  describing. Bounded (max 2 nudges) so a model that genuinely can't act still
  exits cleanly, and it never fires after real work has started (a true
  completion summary is left alone). Pairs with the 0.13.10 multi-tool fix.

## [0.13.10] — 2026-06-12

### Fixed
- **Agent "says it's working but does nothing" on cloud models (multi-tool turns
  silently lost).** Ollama Cloud streams each tool call on its own line with the
  slot index nested under `function.index` and complete object arguments. The
  parser read only the top-level `tc.index` (absent on this shape) and fell back
  to the array position — always 0, since each line holds one call — so a turn
  with several tool calls **collapsed into slot 0, each call clobbering the
  previous**. A coding agent issuing multiple edits per turn lost all but the
  last (or corrupted to zero → "0 tools"), then narrated ("let me continue…")
  because its edits never landed. Tool-call slot indices are now resolved from
  either shape (`tc.index` or `tc.function.index`). Verified directly against
  `qwen3-coder:480b-cloud` (it tool-calls correctly; the app was dropping them).

## [0.13.9] — 2026-06-12

### Fixed
- **Agent runs on cloud (and big local) models aborted mid-reply with
  "AbortError: Fetch is aborted."** The Ollama agent client used a flat 120s
  *total*-request timeout, so a long-but-actively-streaming response — e.g.
  `qwen3-coder:480b-cloud` doing multi-minute agentic reasoning — was killed at
  120s even while tokens were flowing. It now uses an inactivity (idle) timeout
  that resets on every received line, with a generous first-byte/cold-start
  window — matching the MLX client. Only a genuinely stalled connection aborts.
- The "run failed" banner for an inner stall/timeout (not a user Stop) now reads
  as an actionable "the stream stalled — send again to retry" instead of the
  cryptic `AbortError: Fetch is aborted`.

## [0.13.8] — 2026-06-12

### Fixed
- **Cloud models failed to install with "pull model manifest: file does not
  exist."** The Model Library built the pull tag as a bare `<name>:cloud`, but
  Ollama's size-tagged cloud models use `<name>:<size>-cloud`
  (`gpt-oss:120b-cloud`, `qwen3-coder:480b-cloud`, `deepseek-v3.1:671b-cloud`).
  The bare tag 404'd the manifest, and because a 404 doesn't look like a
  sign-in error, the auto-`ollama signin` retry never kicked in. Cloud pull tags
  now resolve via a verified map → largest-size heuristic → bare `:cloud`
  (`lib/cloud-tags.ts`), so "Get cloud" uses the real tag and the existing
  sign-in flow handles auth.
- **The "vanishing Froglips.app" bug — root cause found and fixed.** The
  Desktop-alias step ran `ln -sf /Applications/Froglips.app ~/Desktop/Froglips`.
  Once `~/Desktop/Froglips` already existed as a symlink to the bundle (true
  after the first release), `ln -sf` *dereferenced* it and created the new link
  **inside** the bundle: `/Applications/Froglips.app/Froglips.app ->
  /Applications/Froglips.app`. That stray self-link in the bundle root broke the
  code-signature seal ("unsealed contents present in the bundle root"), so
  Gatekeeper rejected the app and macOS removed it on launch. `release.sh` now
  removes any existing alias before linking, so it can never write into the
  installed bundle.
- **Release script could also delete a freshly-notarized install.** The
  post-install check ran `rm -rf /Applications/Froglips.app` whenever `spctl`
  didn't confirm within 10s — but `spctl`'s online assessment flakes for seconds
  right after notarization. It now widens the window, treats only an explicit
  reject as fatal, and never deletes (so a broken install can be inspected
  instead of vanishing).

## [0.13.7] — 2026-06-12

### Agent tools — new capabilities
- **`read_files`** — read several files in one call instead of one per turn
  (read-only, no approval). Mirrors the existing `write_files`.
- **`apply_patch`** — land a coordinated change across one or more files as a
  single unified diff, in one approval. Atomic: if any hunk fails to match the
  file exactly, nothing is written (no fuzzy/partial application). Creates new
  files via `--- /dev/null`; refuses deletions (that stays with `delete_path`).
  The approval token is bound to the exact patch text.
- **`search_files` context lines** — pass `context: N` (1–5) to get the lines
  around each match (`before`/`after`), instead of a follow-up `read_file`.
- **`update_plan`** — keep a short pinned checklist for a multi-step job and
  flip step statuses as you go, instead of re-narrating the whole plan each
  turn. Saves tokens and keeps weaker local models on track. Visible in the
  Tool History panel.
- **`read_file` pagination** now returns `next_offset` — the cursor to pass as
  the next `offset` — so the model paginates large files without doing the math.

### Agent loop — optimization
- **Read-only tool calls in a turn now run in parallel.** When a turn issues
  several independent reads (e.g. read three files, grep two trees), their
  backend IPC overlaps via a bounded pool instead of awaiting one at a time —
  result ordering, the per-run read cache, the stall guard, and audit rows are
  all preserved. Writes, approvals, and cloud routes stay strictly serial.
- **Loop-thrash guards widened.** The duplicate-call guard now compares against
  the last few turns (not just the immediately-prior one), so an A/B/A/B
  oscillation is caught instead of running to the turn limit. The same-target
  stall guard now also covers a repeated identical `search_files`, not only
  chunked `read_file`s.

### Fixed
- **Release build was silently broken by a dependency-resolution drift.**
  `embedder.rs` needs `reqwest`'s `blocking` feature, which had been satisfied
  transitively; a `cargo update` (from the earlier toolchain refresh) dropped
  it, breaking a clean test/release compile. Now declared explicitly.

## [0.13.6] — 2026-06-12

### Performance — Chat
- **A streaming reply no longer re-renders the whole chat window.** The
  per-token reply text used to live in the chat window's state, so every frame
  (~60×/sec) re-rendered the composer, toolbar, context meter, and rollover
  banner — even though only the streaming bubble changes. The text now lives in
  an isolated child; the window holds just an "is streaming" flag (flips twice
  per reply, not per token), so the heavy controls stay put and frames go to
  the text you're reading. (A focused review confirmed the rest of the chat
  hot path — token coalescing, no per-token markdown, windowed history,
  cached highlighting — was already optimized.)

## [0.13.5] — 2026-06-12

### Agent — tool-calling
- **The agent stops writing files through the shell.** It now uses `write_file`
  for source files instead of `run_shell` with `cat`/heredocs/`tee` (which hit
  the shell command-length limit, scattered files outside the workspace, and
  cost a separate approval per file). The tool descriptions + Coder preset say
  so explicitly, and a `run_shell` command that looks like a file write gets a
  one-line steer toward `write_file`.
- **New `write_files` tool** — create several files in ONE approval-gated call
  instead of N. Scaffolding a multi-file app is now one tool turn (and one
  approval) instead of ten. Confined to the workspace + bound to the exact set
  of paths, like every other write.
- **Configurable agent turn limit.** The default rose 40 → 80, and you can set
  it (5–400) in Settings → General for long multi-file builds. The turn-limit
  message now tells you the work is saved and you can reply "continue."
- **Fewer approval prompts** — `write_files` rides the "approve all writes this
  run" blanket, so a vetted run no longer prompts per file.

## [0.13.4] — 2026-06-12

### Performance — Flows
- **The canvas no longer re-renders 60×/sec during a run.** A streamed token
  used to rebuild the whole React Flow node array — every node's data object +
  3 closures each — and re-diff all nodes every 16ms for the entire run,
  stealing frames from the output you're actually watching. The per-card
  status map is now referentially stable across output-only updates, the
  canvas is memoized, so a streaming token is a no-op for the graph; only the
  one card whose text grew repaints.
- **The run panel repaints one row, not all of them.** Each status row is
  memoized on its visible fields, so a streaming card no longer reconciles
  every other card's row on every token.
- **The scheduler stops reading every workflow's full graph each tick.** The
  30-second scan now reads only `(id, updated_at)` and fetches a workflow's
  graph blob only when it actually changed — in steady state, zero blob reads
  per tick instead of one per workflow.

## [0.13.3] — 2026-06-12

### Fixed
- **Stale-clone healing now matches by structure, not prompt text.** v0.13.2's
  heal keyed on identical prompts, so improving a template's wording (the
  path-discipline blocks) made every existing clone stop matching and never
  heal. It now identifies a template clone by its card-id set and conservatively
  fixes only the two things a stale clone has wrong — re-arming an action card
  whose tools are unchanged, and swapping the exact `npm test` verify literal —
  leaving customized tools and custom verify commands alone.

## [0.13.2] — 2026-06-12

### Flows — fixes from a real end-to-end build test
- **Stale template clones now self-heal.** Workflows you cloned from a gallery
  template *before* v0.13.1 froze the old config (action cards not armed, so
  their file/shell tools were silently denied, and a `npm test` verify command
  that failed in non-Node projects). On load, an unmodified template clone is
  re-synced to the current template — armed action cards + the safe
  auto-detecting verify command. Customized workflows are left untouched.
- **No more silent no-ops.** A flow card that needs a dangerous tool but isn’t
  set to run unattended now stops the run with a clear message naming the card
  and tool ("needs arming — open it and enable Unattended"), instead of looping
  while producing nothing.
- **Coder flows stay inside the project.** The Spec/Architect/Implementer and
  Fixer cards now require workspace-relative paths (never `~`/absolute) and
  must create files with `write_file`/`edit_file` — never shell redirection
  (`cat > file`), which bypasses workspace confinement.
- **"Where do files go" is visible.** The Flows run panel shows the active
  project folder ("Files write to: …"), or warns when it’s defaulting to your
  home folder. A failed workspace restore at startup is now logged instead of
  silently swallowed.


## [0.13.1] — 2026-06-12

### Fixed — Flows
- **Built-in templates now actually run.** Every gallery template (Feature
  Crew, Bug Hunter, the five security workflows) shipped with its action
  cards in attended mode, so the runner silently denied every shell/edit/
  commit/API call — the flows looked like they ran but did nothing. The
  vetted action cards are now armed; authorization gates and read-only cards
  stay denied, and irreversible tools (delete/kill) remain hard-denied.
- **Critic verify command is safe by default** — auto-detects npm/cargo and
  no-ops cleanly when neither is present, instead of failing every iteration
  on a missing `npm test` and burning the whole retry budget.
- **Self-consistency votes actually vote** — samples now vary across members
  (so they can disagree), the vote compares the structured verdict line, and
  free-text cards use synthesis honestly instead of paying for a vote that
  never matched.
- A thrown run (e.g. an unreviewed advanced flow hitting its arm gate) no
  longer leaves a card stuck on "running" with an orphaned timer.

### Performance — Flows
- **Cascade escalation refines instead of restarting** — the strong model
  now receives the base draft + the critique, rather than re-solving from
  scratch (the call you escalate specifically to avoid paying twice).
- The Flows page no longer re-renders wholesale on every streamed token;
  CardForm and the canvas stop rebuilding heavy structures each keystroke.
- Critic skips the verify run on its final, discarded iteration.
- The scheduler stops re-parsing every workflow graph and pruning its
  bookkeeping table on every 30-second tick.

## [0.13.0] — 2026-06-12

### Flows — the agent workforce
- **Build a Flow from chat.** Describe a workflow in agent mode and the
  assistant constructs it via `create_flow`. A new **advanced mode** lets it
  author powerful Flows — critic loops with a real verify command, cascade
  escalation, mixture-of-agents — with web/edit/shell tools. Any card the
  assistant grants elevated tools lands flagged **Needs review**: the runner
  *and* the scheduler refuse to run it until you open it and **Arm** it. The
  assistant can never auto-run, schedule, or self-approve a Flow.
- **Scheduled Flows with a date & time.** Pick when a Flow runs — a one-shot
  calendar date+time, `daily HH:MM`, or `every Nm/Nh` — from a proper picker.
  A one-shot missed while the app was closed runs once on next launch.
- **Flows Wave 1 primitives.** Critic nodes can run a real shell *verify
  command* and score against its exit code (execution-grounded review); the
  verifier judges from its own stance; budget ceilings apply to every node
  type; a `Halt when` gate stops a flow on a blocking verdict.
- **Dev-workforce templates** in the gallery: **Feature Crew** (spec →
  architect → implement → review → ship) and **Bug Hunter** (reproduce →
  vote-localize → fix → independent verify). The model you have loaded does
  the work; only the hardest reasoning escalates to a flat-rate hosted tier.
- **Five defensive security templates** (category *Security*): Security
  Auditor, Vuln Bug Hunter, Supply-Chain Sentinel, Exposure Monitor (breach
  self-check — the model never sees your HIBP key), and Threat Model Crew.
  Every template touching a live target or personal data opens with an
  authorization gate.

### Agent
- **Real API access.** The Coder preset gained web/HTTP tools, and a new
  **saved-API registry** (Settings → APIs) lets the agent call any registered
  API *by name* — your key is kept by Froglips and injected server-side, so
  the model never sees the secret. A capability assertion in the system prompt
  stops small models from falsely claiming they "can't access the web/APIs."
- **Run visibility.** The agent status pill now shows the current tool, the
  iteration count, a live elapsed clock, and a per-tool call-count tooltip.

### Chat & onboarding
- **Self-healing send** — the composer is never disabled; your first message
  starts the selected model automatically, and switching models hot-swaps in
  place. No more "pick a model and press Start" ceremony.
- **Code blocks** get a language label + copy button; **LaTeX** math renders.
- **Onboarding** no longer ends in a hallucinated first reply on a fresh Mac;
  the starter-model catalog is sized to your machine's RAM; an empty install
  leads with "Download a starter model."
- **Voice dictation** now works (native on-device speech recognition), and the
  microphone permission prompt actually appears.

### Security & correctness
- `call_api` hardened: the injected key is pinned to the registered host
  across redirects, model headers are deny-filtered, and the key is redacted
  from responses.
- All multi-statement writes use `IMMEDIATE` transactions (fixes a rare
  reply-loss under concurrent writes).
- Atomic installs (stage + rename) and a retrying Gatekeeper gate.
- Toolchain pinned (Rust 1.96, Node 22 in CI) and a CI gate that fails on
  undeclared CSS tokens.

### Design
- CSS token-system integrity pass (fixes borderless panels and light-mode
  regressions); consistent code-block and feedback styling.

## [0.12.0] — 2026-06-09

### Distribution
- **Notarized builds** — releases are now signed with a Developer ID
  certificate, notarized by Apple, and stapled. The app opens with a normal
  double-click; the Gatekeeper right-click/`xattr` workaround is gone.
- Release pipeline verifies notarization (`spctl` must report
  "Notarized Developer ID") and self-heals a bundler signature clobber
  before shipping; the release aborts if Gatekeeper rejects the build.

### Performance
- Agent-mode replies now stream live into the chat bubble (previously the
  bubble froze on its first frame until the turn finished).
- Boot: main bundle slimmed 606 → 437 kB; window opens at its saved size and
  position with no resize jump; theme applies before first paint.
- Long chats: plain chat now fits history to the model's context window and
  stops re-sending old pasted images every turn.
- Cloud sends reuse a pooled TLS connection (~30-120 ms faster first token);
  RAG search and re-indexing are dramatically cheaper on large corpora.

### Multi-model chat router
- **Auto-route** — a chat toggle that picks the best-fit configured model per
  message: keyword fast-path → semantic match → small-LLM classifier → default.
  Each answer is attributed to the model that produced it (transcript dividers +
  a live "→ route · model · method" chip); falls back to the active model on any
  failure. Agent mode keeps the active model.
- **Router configurations** — named, note-able bundles of routes ("Hybrid
  cloud+local", "All-local private", …); switch the whole set in one click.
  Stored locally; a legacy flat route list auto-migrates to a "Default" config.
- **Semantic stage** — each route carries example *utterances*, embedded (via the
  local `nomic-embed-text` path) into a cached prototype; a message is matched by
  cosine in ~10-100 ms, skipping the LLM classifier for clear cases. The
  classifier disables thinking (`think:false`) so reasoning models don't return
  empty replies.
- **Test routing box** — type a message and see which route + model it would take
  (with the cosine score) without sending a real chat.
- Architecture + phased plan: `docs/ROUTER_DESIGN.md`.

### Flows — orchestration nodes (make small models punch up)
- **New node types** on the workflow canvas — a card can now be more than a
  single agent pass. Pick a **Node type** in the card editor:
  - **Mixture-of-Agents** — N proposers run in parallel, then one synthesis
    pass merges them into the single best answer.
  - **Self-Consistency** — sample the same prompt N times, then majority-vote
    or merge the most consistent answer.
  - **Critic Loop** — generate → critique (scored) → revise, until it clears a
    pass mark or hits the iteration cap (self-refine).
  - **Cascade** — run a cheap/local model first; if a critic scores it below a
    threshold, escalate to a stronger model (e.g. an Ollama `:cloud` tag).
  - **Router** — a classifier picks the best-fit route (model / backend / role)
    for the task, then runs it.
  - **Blackboard** — snapshot / summarize / clear the shared run scratchpad so
    downstream cards share state.
  - **Budget** — run a card under a token and/or wall-clock ceiling, returning
    the best effort so far when the cap is hit.
  All node types reuse the existing agent loop, so tools / MCP / approval gates /
  streaming all work inside them. Orchestrator cards show a node-type badge on
  the canvas. Confidence (no logprobs) is scored by a critic pass.
- **Seeded "Demo — Orchestration Showcase" flow** — Planner → MoA researchers →
  Critic loop → Reporter, all on the active local model.

### Built-in agent tools
- **`run_code`** — execute a snippet (python / node / bash / sh / ruby) in a
  throwaway interpreter with a wall-clock timeout, capped output, and cleanup.
  Arbitrary code execution — gated behind the same approval-token flow as
  `run_shell` (bound to language + code).
- **`calculate`** — exact arithmetic via a safe hand-written shunting-yard
  evaluator (never `eval`): `+ - * / % ^`, parens, unary minus, and
  sqrt/sin/cos/ln/log/… plus pi/e/tau.
- **`remember` / `recall_memory`** — agents can now deliberately save + semantic-
  search long-term memory (the existing scoped vector store), not just receive
  auto-recall. Scopes: global / project / conversation.

### Roundtable ("Table")
- **Reasoning-model support** — capture `reasoning` / `reasoning_content` from
  thinking models (OpenRouter *and* Ollama, e.g. `gemma4`); a reasoning-only
  turn falls back to that text instead of being dropped as "empty response".
- **Backend-aware per-turn timeout** — local (Ollama) seats get a longer
  window (cold-load/reload) than cloud; a timed-out cloud turn is reported as
  a timeout, not committed/billed as done.
- **Ollama Cloud (`:cloud`) seats** are no longer mis-flagged as "local" —
  the "2+ local models reload each turn" warning/gate only counts truly-local
  models.
- **Pre-run gating** — Start requires ≥2 seats and two-click-confirms a 2+
  local-model config (which reloads each turn and usually times out).
- **`sanitizeTurn` hardening** — never manufactures an empty turn; distinguishes
  a real speaker hijack from a vocative addressing another participant.
- **One-click Reset** — restores default seats/topic/rounds/budget/memory.
- Budget gate now counts failed turns' input tokens; transcript bubbles
  memoized; inject ignores IME-composition Enter; misc guards.

### Security / storage
- **API keys moved from the macOS login Keychain to a `0600` `secrets.json`**
  (custom backends + MCP remote tokens). The Keychain ACL reset on every
  ad-hoc re-signed build and re-prompted on access; the local owner-only file
  removes the prompt. `security-framework` dependency dropped.
- A corrupt `secrets.json` is now quarantined to `secrets.json.corrupt` + logged
  instead of silently wiping (then overwriting) stored keys.
- SSRF hardening: block IPv4-mapped IPv6 (`::ffff:169.254.169.254`) + the
  Alibaba metadata IP `100.100.100.200` across the MCP and custom-backend
  guards; the custom backend now DNS-resolves + pins (no rebind TOCTOU).
- Path-safety write denylist extended to browser-profile dirs (Chrome/Firefox/
  Safari) to match the agent fs layer.

#### Security audit (multi-round hardening pass)
- **Case-insensitive path denylists** — macOS APFS is case-insensitive but
  case-preserving, so the read/write/credential denylists (agent fs gate, the
  backup/export/import write-dest gate, and project-policy `denied_write_paths`)
  could be bypassed by changing the case of the target (`~/.SSH/id_ed25519`,
  `.ENV`, `Secrets/`). All path comparisons now fold ASCII case via a shared
  component-wise helper; the read gate was widened to all of `/etc`.
- **Tool-confirmation gate completeness** — `format_code`, `screenshot`,
  `show_notification`, `remember` (memory-store write), `watch_path`,
  `stop_watch`, and `task_cancel` now require confirmation like every other
  side-effectful tool (they previously ran without a prompt). Dry-run is now
  default-deny (read-only allowlist), so `run_code` / `task_create` and any new
  tool are suppressed under "side-effects suppressed" instead of executing.
- **Untrusted-output fencing** — `run_shell` / `run_code` stdout+stderr,
  `diff_files`, `git status`/`branches`, HTTP response headers, `web_search`
  titles, `list_dir` entry names, and subagent answers are now injection-scanned
  + DATA-fenced before re-entering the model (closing the gaps where command and
  metadata output bypassed the existing wrapping).
- **Secret store + DoS** — `secrets.json` is written via `O_EXCL` (no symlink-
  follow, guaranteed `0600`); OAuth/MCP HTTP bodies (success + error paths) and
  workflow `graph_json` are size-capped before parsing.
- **Least privilege** — subagent tool grants are intersected with the parent's
  (a preset can't broaden scope); the unused `opener` renderer capability was
  dropped; `open_path_in_editor` is confined to the workspace.
- **Browser tool** (off-by-default feature) — Chrome's DNS resolver is pinned to
  the validated IP (`--host-resolver-rules`) to close a rebinding TOCTOU.

### MCP / Tools
- **One-click OAuth** for remote MCP servers — browser authorization
  (discovery → dynamic client registration → PKCE/S256 → loopback callback →
  token + refresh), all SSRF-pinned. No more pasting API keys for OAuth servers.
- OAuth endpoints require https (loopback http allowed); 401 → auto-refresh → retry.

### Table (outcomes) / Flows
- **Saved roundtables** — keep multiple named roundtables; the Table landing is
  a Flows-style list.
- **Persisted outcomes** — a completed run auto-saves (transcript + totals) to
  the DB (migration v17), with per-table run history, a read-only viewer,
  **Save to file** (Markdown/JSON), and **Run again**.
- Fixed: cloud-capable rows (e.g. `gemma4`) show as Installed when a local tag
  (`gemma4:latest`) is present; Remove targets the real tag.

### Chat
- Tool calls/results hidden from the transcript; the stream shows only the
  answer + a live **Thinking… / Running tools…** status. Expand the full call
  history via the toolbar **History** button.
- Cold-start: the landing shows on first launch (no conversation yet) and guides
  "pick a model + Start"; backend-crash/restart messages now surface.

### UI / premium pass
- Two-layer elevation shadows, tactile `:active` press, tinted selection + thin
  scrollbars, shell gradient frame, soft input focus rings, card hover-lift,
  premium Flows canvas (selection ring, arrowhead edges, grabbable handles),
  unified modal enter-animation + frosted backdrop.
- **lucide-react icon system** replaces ~90 emoji/Unicode glyph icons app-wide.
- EmptyState + skeleton loaders; readable agent-toolbar metrics; "Claude
  Skills" → "Skills".

### Production / reliability
- App version + a "Report an issue" link in Diagnostics.
- `release.sh` documents the Developer ID signing + notarization env contract.
- Setup wizard distinguishes Ollama running / installed-but-stopped (→ run
  `ollama serve`) / not-installed (→ download).
- HuggingFace library load failures get a Retry; the native-chat error path no
  longer hangs the spinner.

### Fixes
- Ollama model pulls stream a clean progress bar (ANSI/`\r` stripped) instead
  of raw terminal output.
- Conversation context menu clamps to the viewport (no off-screen clipping).

## [0.11.1]

A local-first macOS desktop app for chatting with local and cloud LLMs.

### Core

- **Chat** — streaming conversations against local (MLX / Ollama / in-process
  native) and cloud (`*:cloud`, OpenRouter, custom OpenAI-compatible) backends,
  with conversation history, soft-delete, and a memory/profile system.
- **Roundtable** — multi-model conversations: several models take turns on a
  shared transcript with a director, per-turn budget/time caps, and graceful
  per-turn failure handling.
- **Flows** — card-based agent workflows with an App-level run provider so a run
  survives navigation, a scheduler, and a scratchpad.
- **Tools / Agent mode** — gated tool use (shell, file, web, http) with an
  approval model, plus MCP servers as the extension mechanism.
- **Model library** — live HuggingFace + ModelScope search, a curated Ollama
  catalog, OpenRouter, and an *Installed* tab with sizes + total disk usage.
- **Vision** — image attachments in chat for vision-capable models.

### Platform

- Tauri 2 + Rust + React, macOS-only for 1.x.
- Local-only, no telemetry. All user data (settings, history, weights) lives in
  `~/.local-llm-app/` and never leaves the device.
- Signed minisign releases via GitHub Releases with an in-app auto-updater.
- SQLite persistence with an immutable migration ladder.
