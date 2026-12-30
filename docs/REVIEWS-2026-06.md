# Code reviews of June 2026

One page in place of five documents written between 12 and 17 June 2026, when
Froglips went from 0.13.11 to 0.14.16. The originals are in the
[project's history](https://github.com/Jeritano/FrogLips/tree/5317eb4e2025147a924c2b6206c87d79fe1525a3/docs).
This page says what each review found, what was done, and what is still as it
was. Everything under "Still true" was checked against the
code of 0.14.43 on 29 December 2026. Later reviews are described in the
[changelog](https://github.com/Jeritano/FrogLips/blob/main/CHANGELOG.md), from
0.14.17 on.

## What was found and fixed

| Review | Confirmed | Outcome |
| --- | --- | --- |
| Security audit, 12 June | 39 (5 high, 17 medium, 17 low) | 38 fixed by 0.13.13, 1 kept by design |
| Whole code, 13 June | 76 (10 medium, 66 low) | 74 fixed in 0.13.14, the other 2 in 0.14.0; one leftover closed since |
| Architecture, 14 June | 44 (3 high, 30 medium, 11 low) | done in ten steps in 0.14.0, with five parts put off (below) |
| Messaging channels, 17 June | 24, of which 5 confirmed that a control works | 19 fixed in 0.14.15 |

**Security audit.** Shell commands ran without a sandbox and outside the
workspace; the browser could be redirected into the local network; a few tools
acted without an approval of their own; text from files, pages and programs
reached the model unmarked; API keys were stored in a plain file. Since then the
shell runs in a macOS sandbox, every acting command checks its own one-time
approval, outside text is fenced and scanned, and keys are in the Keychain, or
in a file only your account can read.

**Whole code.** Mostly speed and correctness: files read again for every page,
lists and caches that only grew, work repeated on every step of a run, database
upkeep on every message, and previews that did not match what the tool then did.
The leftover was one file save, for conversations from the Table, that could
follow a link swapped in at the last moment; it now refuses links as it opens
the file.

**Architecture.** One list of tools, one list of protected paths, and one place
for settings, in place of copies kept in step by hand. The largest files were
split, database upgrades got one path, search got an index, and local models got
a queue.

**Messaging channels.** Two starts at once could leave a channel running that
nothing could stop, a sender list grew without end, a silent mail server could
stall its channel, and queued messages were lost without a word. The limits on
what a remote sender can make the agent do were checked and held.

## Still true

- **No workspace chosen** (kept by design). The file tools then work in the home
  folder, without the protected and credential files. Choosing a workspace
  narrows them to it.
- **One workspace for the whole app.** Runs share it. A change is refused while a
  run is using another one.
- **The approval dialog belongs to the run loop**, not to `executeTool`. The
  native side does not rely on it: each acting command checks the approval it was
  given, and a test fails when a new one does not
  (`src-tauri/src/commands/approval_rules_tests.rs`).
- **The window and the native side are one app.** The page has no direct access to
  files or programs and can only call the commands the native side offers.
- **Flows run their cards in order.** One card can split its work into several
  tasks that run side by side, but the cards themselves form a single line.

The fifth part put off in 0.14.0, carrying on with a run after the window was
reloaded, was added in 0.14.5 ("Resume run").

## The product study

A study of the whole app, also from June, listed what kept it from feeling
finished. Among what was built since: math and a copy button in code blocks,
starting the chosen model when you send, model suggestions that fit the Mac's
memory, steering a run while it works, the agent's own checklist for long jobs, a
history of flow runs, and for flows a check that runs a real command, limits on
time and tokens, a stop condition, and a card whose tasks run side by side.

Not built: keeping the earlier answer when one is regenerated, a flow card that
repeats other cards until a condition is met, a tool that lets the agent add to
the document library, and a window with a see-through background.

## Where the security flows come from

The five flows in the gallery's Security group are for your own code, systems and
accounts, or for ones you are allowed to test. They follow patterns that were
common in 2026:

- **A scanner first, a model second.** A tool such as Semgrep reports everything it
  suspects; the model only judges each report with the code in front of it.
- **One agent proposes, another refutes.** What cannot be refuted is kept.
- **Ask first.** A flow that touches a live system or personal data starts by
  asking whether you are allowed to, and stops if not.
- **Look at your own exposure:** known breaches of your accounts
  ([Have I Been Pwned](https://haveibeenpwned.com/api/v3)) and mail settings that
  let others write in your name. Passwords stay out of it: the flow explains how
  to check one without giving it to the app.
