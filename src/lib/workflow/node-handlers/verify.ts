/* ── Verify command ──────────────────────────────────────────────────────────
 *
 * A card's own shell command. It must be one line of visible text, then gets
 * the same treatment as a `run_shell` tool call: tool settings, risk class,
 * project policy, approval, then an audit row for every outcome, refusals
 * included.
 */

import type { AuditApproval, AuditOutcome } from "../../../types";
import {
  classifyToolRisk,
  recordAuditSafe,
  SHELL_TOOL,
} from "../../agent-loop/dispatch";
import { policyDecisionFor } from "../../agent-loop/runner";
import {
  changedSinceApproved,
  noteCommandApproved,
} from "../../agent-loop/project-changes";
import { api } from "../../tauri-api";
import { verifyCommandProblem } from "../command-text";
import { errMsg } from "./shared";
import type { NodeRunContext } from "./types";

/** Tail of the verify command's combined stdout+stderr fed to the critic. */
const VERIFY_OUTPUT_TAIL = 2000;
/** Wall-clock budget (seconds) for a verify command — builds/test suites
 *  routinely outlive the 30s shell default. Rust clamps to [1, 600]. */
const VERIFY_TIMEOUT_SECS = 300;

export interface VerifyOutcome {
  /** Process exit code; null when the command did not run. */
  exitCode: number | null;
  /** Last ~{@link VERIFY_OUTPUT_TAIL} chars of combined stdout+stderr. */
  tail: string;
}

/** Why the command may not run, or null when it may. `asked` is set when
 *  a person approved it in the dialog. */
async function refusal(
  ctx: NodeRunContext,
  cmd: string,
  asked: { value: boolean; byPolicy: boolean },
): Promise<{ kind: string; message: string } | null> {
  const { base } = ctx;
  // Only text the user could read in full when approving it may run.
  const hidden = verifyCommandProblem(cmd);
  if (hidden) {
    return {
      kind: "hidden_characters",
      message: `${hidden} Open the card and edit it.`,
    };
  }
  if (base.disabledTools?.includes(SHELL_TOOL)) {
    return {
      kind: "tool_disabled",
      message: "run_shell is switched off in Skills & Tools",
    };
  }
  if (base.dryRun) {
    return { kind: "dry_run", message: "dry run, nothing was executed" };
  }
  const args = { command: cmd };
  const workspaceRoot = base.workspaceRoot ?? null;
  const risk = await classifyToolRisk(SHELL_TOOL, args, { workspaceRoot });
  const verdict = policyDecisionFor(
    base.projectPolicy,
    SHELL_TOOL,
    args,
    risk,
    workspaceRoot,
    changedSinceApproved(workspaceRoot, cmd),
  );
  if (verdict === "denied") {
    return { kind: "policy_denied", message: "denied by the project policy" };
  }
  if (verdict === "auto") {
    asked.byPolicy = true;
    return null;
  }
  const decision = await base.requestConfirmation(SHELL_TOOL, args, risk);
  if (decision.approve && decision.reason === "user_allow") {
    noteCommandApproved(workspaceRoot, cmd);
    asked.value = true;
  }
  if (decision.approve) return null;
  return {
    kind: decision.reason ?? "user_deny",
    message:
      "not approved (turn on auto-approve for this card to let it run its verify command)",
  };
}

/**
 * Run `cmd` through the confined shell. A command that is refused or cannot
 * start fails the card, so no score is reported without the check behind it.
 * A dry run or a stopped run returns an outcome that says nothing ran.
 */
export async function runVerifyCommand(
  ctx: NodeRunContext,
  cmd: string,
): Promise<VerifyOutcome> {
  const started = performance.now();
  const audit = (
    approval: AuditApproval,
    outcome: AuditOutcome,
    resultBody: string,
    errorKind: string | null = null,
  ) =>
    recordAuditSafe({
      toolName: SHELL_TOOL,
      args: { command: cmd },
      resultBody,
      durationMs: performance.now() - started,
      approval,
      outcome,
      errorKind,
      conversationId: ctx.base.conversationId,
      workflowRunId: ctx.base.workflowRunId ?? null,
    });

  let refused: { kind: string; message: string } | null;
  const asked = { value: false, byPolicy: false };
  try {
    refused = await refusal(ctx, cmd, asked);
  } catch (e) {
    refused = { kind: "risk_check_failed", message: errMsg(e) };
  }
  if (!refused && ctx.signal.aborted) {
    refused = { kind: "aborted", message: "the run was stopped" };
  }
  if (refused) {
    audit("denied", "denied", refused.message, refused.kind);
    ctx.emit(`Verification did not run: ${refused.message}\n`);
    if (refused.kind !== "dry_run" && refused.kind !== "aborted") {
      throw new Error(`The verify command did not run: ${refused.message}`);
    }
    return {
      exitCode: null,
      tail: `[verification command did not run: ${refused.message}]`,
    };
  }

  const approval: AuditApproval = asked.byPolicy ? "auto" : "user_allowed";
  ctx.emit(`Running verification: ${cmd}\n`);
  // Cancel the exact operation when the run is stopped or a time budget fires;
  // otherwise the command outlives the run by up to VERIFY_TIMEOUT_SECS.
  const opId = `wf-verify-${crypto.randomUUID()}`;
  const onAbort = () => {
    void api.agentCancelShell(opId).catch(() => undefined);
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const r = await api.agentRunShell(
      cmd,
      {
        cwd: ctx.base.workspaceRoot ?? undefined,
        timeout_secs: VERIFY_TIMEOUT_SECS,
        // A command a person approved in the dialog may read what it names.
        ...(asked.value ? { asked: true } : {}),
      },
      opId,
    );
    audit(approval, "ok", JSON.stringify(r));
    const combined = [r.stdout, r.stderr].filter(Boolean).join("\n");
    const tail =
      combined.length > VERIFY_OUTPUT_TAIL
        ? `…${combined.slice(-VERIFY_OUTPUT_TAIL)}`
        : combined;
    ctx.emit(
      `Verification exit code: ${r.exit_code}${r.timed_out ? " (timed out)" : ""}\n`,
    );
    return {
      exitCode: r.exit_code,
      tail: r.timed_out ? `${tail}\n[verification timed out]` : tail,
    };
  } catch (e) {
    audit(approval, "error", errMsg(e), "verify_failed");
    ctx.emit(`Verification failed to run: ${errMsg(e)}\n`);
    throw new Error(`The verify command could not run: ${errMsg(e)}`);
  } finally {
    ctx.signal.removeEventListener("abort", onAbort);
  }
}
