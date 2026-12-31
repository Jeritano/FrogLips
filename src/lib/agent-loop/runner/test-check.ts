import type { AuditOutcome, ToolCall } from "../../../types";
import { splitPlainCommand } from "../shell-approvals";
import { inWorkspace, testCommandFor, type TestCommand } from "../test-command";
import { isFileTool, toolTargets } from "../tool-targets";
import type { AgentRunOptions } from "../types";
import type { AgentRun } from "./run";

/** Failed runs before the model has to report instead of trying again. */
const MAX_FAILED_RUNS = 3;
/** The longest a command may take. */
const TIMEOUT_SECONDS = 600;
/** What a shell returns for a program it cannot find or may not start. */
const NOT_STARTED = [126, 127];

/** Changing only these does not call for a test run. */
const TEXT_FILE = /\.(?:md|markdown|txt|rst|pdf|csv|png|jpe?g|gif|svg|webp)$/i;
const TEST_FILE =
  /(?:^|\/)(?:tests?|__tests__|specs?)\/|[._-](?:test|spec)s?\.[^/.]+$|(?:^|\/)test_[^/]*$/i;
/** A command that runs a whole project's tests and nothing else. */
const RUNS_ALL_TESTS =
  /^(?:(?:npm|pnpm|yarn)(?: run)? test|cargo test|go test \.\/\.\.\.|swift test|node --test|(?:python3? -m )?pytest(?: -[qvsx]+)*|python3? -m unittest(?: discover)?)$/;

/** What a finished command says about itself. */
interface ShellOutcome {
  exit_code?: unknown;
  timed_out?: unknown;
}

/**
 * Runs the project's own tests before a chat takes "done" for an answer. The
 * run is an ordinary `run_shell` call the app makes for the model: it passes
 * the same gates, sandbox and audit, and the model reads its result.
 */
export class TestCheck {
  /** Changed files whose project has not passed its tests since. */
  private readonly untested = new Set<string>();
  /** Projects whose tests passed after the last change. */
  private readonly passedIn = new Set<string>();
  /** Test files changed after a run failed. */
  private readonly changedTests = new Set<string>();
  private failedRuns = 0;
  /** What the last run came to; null = none, or it passed. */
  private problem: { kind: "failed" | "not run"; test: TestCommand } | null = null;
  /** The call made here whose result is not in yet. */
  private open: { id: string; test: TestCommand; ran: boolean } | null = null;
  private ended = false;

  constructor(private readonly opts: AgentRunOptions) {
    this.ended =
      !opts.testBeforeDone || opts.dryRun === true || opts.origin?.kind !== "chat";
  }

  /** The model wants to end the run: the test call to make first, if any. */
  async callBeforeEnd(run: AgentRun, turn: number): Promise<ToolCall | null> {
    // The model needs a turn to answer the result.
    if (this.ended || turn >= run.maxTurns || !run.access.permits("run_shell")) return null;
    if (this.failedRuns >= MAX_FAILED_RUNS) return null;
    for (const file of this.untested) {
      const test = await testCommandFor(file, this.opts.workspaceRoot);
      if (this.opts.signal.aborted) return null;
      if (!test || this.passedIn.has(test.folder)) {
        this.untested.delete(file);
        continue;
      }
      const id = `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
      this.open = { id, test, ran: false };
      const args = { command: test.command, cwd: test.folder, timeout_secs: TIMEOUT_SECONDS };
      return { id, type: "function", function: { name: "run_shell", arguments: args } };
    }
    return null;
  }

  /** Take in a call that ran. */
  noteCall(
    { id, name, args }: { id?: string; name: string; args: Record<string, unknown> },
    outcome: AuditOutcome,
    result: string,
  ): void {
    if (this.ended) return;
    if (isFileTool(name)) {
      // One that failed may have changed some of its files first.
      for (const path of toolTargets(name, args).writes) {
        if (TEXT_FILE.test(path)) continue;
        this.untested.add(path);
        this.passedIn.clear();
        if (this.failedRuns > 0 && TEST_FILE.test(path)) this.changedTests.add(path);
      }
      return;
    }
    if (name !== "run_shell") return;
    const ended = outcome === "ok" ? exitOf(result) : null;
    if (this.open && id === this.open.id) {
      const { test } = this.open;
      this.open.ran = true;
      if (ended === 0) this.passed(test.folder);
      else if (ended === null || NOT_STARTED.includes(ended)) {
        this.problem = { kind: "not run", test };
        this.ended = true;
      } else {
        this.problem = { kind: "failed", test };
        this.failedRuns++;
      }
      return;
    }
    // The model ran them itself. Anything more than the plain command can hide
    // a failure: `npm test | tail` ends well whatever the tests did.
    const command = splitPlainCommand(String(args.command ?? ""))?.join(" ") ?? "";
    if (ended === 0 && RUNS_ALL_TESTS.test(command)) {
      this.passed(inWorkspace(String(args.cwd ?? ""), this.opts.workspaceRoot));
    }
  }

  private passed(folder: string): void {
    this.passedIn.add(folder);
    if (this.problem?.test.folder === folder) this.problem = null;
  }

  /** After the turn of a call made here: what the model is told about it. */
  noteForModel(): string | null {
    if (!this.open) return null;
    const { test, ran } = this.open;
    this.open = null;
    if (!ran) {
      // Refused: the model has been told, and nobody is asked again.
      this.ended = true;
      return null;
    }
    if (!this.problem) {
      return `[agent-loop] The app ran the project's tests (${test.command}) after your changes and they passed. If the work is done, say in a few words what you changed.`;
    }
    if (this.problem.kind === "not run") {
      return `[agent-loop] The app tried to run the project's tests (${test.command}), but they could not run or did not finish. Do not claim that they pass. Say what you changed and what the result above says.`;
    }
    if (this.failedRuns >= MAX_FAILED_RUNS) {
      return `[agent-loop] The project's tests (${test.command}) failed again, ${this.failedRuns} times now. Stop changing files. Tell the user which tests fail, what you tried, and what you think the cause is.`;
    }
    return (
      `[agent-loop] The app ran the project's tests (${test.command}) after your changes and they FAILED; the output is in the result above. ` +
      "Find the cause and fix the code, then finish: the tests are run again. " +
      "Do not delete, skip or weaken a test to make it pass. If a test itself is wrong, or a failure has nothing to do with your change, leave it and say so. " +
      `${MAX_FAILED_RUNS - this.failedRuns} more run(s) before you have to stop.`
    );
  }

  /** What the person is told under the run's last answer; "" = nothing. */
  get closingNotice(): string {
    const notes: string[] = [];
    if (this.problem?.kind === "failed") {
      notes.push(`The project's tests failed on their last run (\`${this.problem.test.command}\`), so this is not finished.`);
    } else if (this.problem) {
      notes.push(`The project's tests could not run or did not finish (\`${this.problem.test.command}\`), so this is untested.`);
    }
    if (this.changedTests.size > 0) {
      const names = [...this.changedTests].slice(0, 5).join(", ");
      notes.push(`Test files were changed after a test had failed: ${names}. Check that they still test the right thing.`);
    }
    return notes.length > 0 ? `\n\n[${notes.join(" ")}]` : "";
  }
}

/** The exit code of a command that ran to its end; null when it did not. */
function exitOf(result: string): number | null {
  try {
    const r = JSON.parse(result) as ShellOutcome | null;
    return typeof r?.exit_code === "number" && r.timed_out !== true ? r.exit_code : null;
  } catch {
    return null;
  }
}
