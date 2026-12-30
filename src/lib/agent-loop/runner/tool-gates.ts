import type { AuditApproval, AuditOutcome, ToolCall } from "../../../types";
import { api, type KillTarget } from "../../tauri-api";
import {
  coveredByAdvanceApproval,
  isRoutineReading,
  mayChangeProjectFiles,
  policyDecisionFor,
  rememberableCommand,
} from "../approvals";
import { ACTS_ON_PAGE, pageFor } from "../browser-page";
import { lookUpComputerUseTarget } from "../computer-targets";
import {
  COMPUTER_USE_TOOLS,
  DANGEROUS_TOOLS,
  classifyToolRisk,
  parseToolArgs,
  toolCallSig,
} from "../dispatch";
import type { EgressVerdict } from "../egress";
import { fullAccessStop, type StopReason } from "../full-access";
import { lookUpKillTarget } from "../kill-target";
import { isMcpToolName } from "../mcp-tools";
import { checkToolPermission } from "../permissions";
import { localAppUrl, personOnlyReason } from "../person-only";
import {
  changedSinceApproved,
  noteCommandApproved,
  noteUnaskedChange,
} from "../project-changes";
import { rejectionBody } from "../runner-helpers";
import type { ComputerUseTarget, ConfirmContext, Risk, UndoTarget } from "../types";
import { lookUpUndoTarget } from "../undo-target";
import type { ReadAhead } from "./prefetch";
import type { AgentRun } from "./run";
import { DENY_MESSAGE_BY_REASON, VALID_DENY_REASONS } from "./run-approvals";

/** Not exported, so only `passGates` can make a `ClearedCall`. */
const PASSED = Symbol("passed every gate");

/** A tool call that passed every gate; `runTool` takes nothing else. */
export interface ClearedCall {
  readonly [PASSED]: true;
  readonly tc: ToolCall;
  readonly name: string;
  readonly args: Record<string, unknown>;
  /** What its result is kept under for later reads; null = not kept. */
  readonly readKey: string | null;
  /** Who allowed it, for the audit row. */
  readonly approval: AuditApproval;
  readonly personApproved: boolean;
  /** A shell command that only reads: it runs without write access. */
  readonly readsOnly: boolean;
  /** The user has Full access on. */
  readonly fullAccess: boolean;
  /** Full access is what allowed this call. */
  readonly free: boolean;
  /** What it acts on, as named to the person. It acts on that only. */
  readonly computerUse?: ComputerUseTarget;
  readonly undo?: UndoTarget;
  readonly kill?: KillTarget;
  readonly page?: string;
}

/** A call on its way through the gates. */
interface Call {
  readonly tc: ToolCall;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly isMcp: boolean;
  /** Only a person may allow it, whatever else was approved. */
  readonly personOnly: boolean;
  readonly free: boolean;
  /** Why it asks although Full access is on. */
  readonly stop: StopReason | null;
  /** Answer it with a refusal and write the audit row. */
  refuse(kind: string, message: string, auditKind?: string): null;
}

/**
 * Everything that stands between a tool call and the tool, in order, top to
 * bottom. Null = the call was refused; the model has its answer and the audit
 * row is written. Each check that refuses returns at once, so the later ones
 * are not reached, and nothing is asked of the person that would be refused
 * anyway.
 */
export async function passGates(
  run: AgentRun,
  tc: ToolCall,
  ahead: ReadAhead,
): Promise<ClearedCall | null> {
  const { opts, access, reads } = run;
  const { workspaceRoot, dryRun = false } = opts;
  const name = tc.function?.name ?? "";
  const parsed = parseToolArgs(name, tc.function?.arguments);
  const args = parsed.ok ? parsed.args : {};
  const answer = (
    kind: string,
    message: string,
    approval: AuditApproval,
    outcome: AuditOutcome,
    errorKind = kind,
  ): null => {
    run.transcript.addToolResult(tc, rejectionBody(kind, message), {
      approval,
      outcome,
      errorKind,
      args,
    });
    run.transcript.publish();
    return null;
  };
  const refuse: Call["refuse"] = (kind, message, auditKind) =>
    answer(kind, message, "denied", "denied", auditKind);

  // 1. The run may call this tool: allowlist, tools and MCP servers switched
  //    off, the Computer Use switch. A model can name a tool it was not offered.
  const permitted = checkToolPermission(access.permissions, name);
  if (!permitted.ok) return refuse(permitted.kind, permitted.message);

  // 2. Its arguments can be read.
  if (!parsed.ok) return answer("bad_arguments", parsed.err, "auto", "error");

  // 3. It is not the same file or search over and over. A result that is
  //    still at hand costs nothing and does not count.
  const readKey = reads.keyOf(name, args);
  const atHand = reads.get(readKey) !== undefined;
  if (!atHand) {
    const enough = reads.countRead(name, args);
    if (enough) return answer("stall_guard", enough, "auto", "stall_guard");
  }

  // 4. Refused natively whatever the answer, so do not ask.
  if (name === "http_request" && localAppUrl(args.url)) {
    return refuse(
      "protected",
      "http_request does not reach programs on this Mac. Open a page with web_fetch or browser_navigate; for other requests to a server you started, use curl in run_shell.",
    );
  }

  // 5. The project policy, Full access, and approvals given ahead. With Full
  //    access on, everything runs but the calls `fullAccessStop` names; a dry
  //    run changes nothing either way.
  const personOnly = personOnlyReason(name, args) != null;
  const fullAccess = access.hasFullAccess();
  const stop = fullAccess && !dryRun ? await fullAccessStop(name, args) : null;
  const free = fullAccess && stop == null;
  const call: Call = {
    tc,
    name,
    args,
    isMcp: isMcpToolName(name),
    personOnly,
    free,
    stop,
    refuse,
  };
  const standing = await standingApproval(run, call);
  if (!standing) return null;

  // 6. Where it sends data. A host the user did not name needs its own answer,
  //    whatever else was approved. Results already at hand send nothing.
  const site: EgressVerdict =
    dryRun || atHand || ahead.has(tc)
      ? { verdict: "allow" }
      : await access.egress.check(name, args);
  if (site.verdict === "deny") return refuse("egress_blocked", site.message);

  // 7. What it acts on is looked up before anyone is asked, so the question
  //    can name it, and only that is touched afterwards.
  //    Desktop input: the app it lands in; never Froglips itself.
  let computerUse: ComputerUseTarget | undefined;
  if (!dryRun && COMPUTER_USE_TOOLS.has(name)) {
    const found = await lookUpComputerUseTarget(name, args);
    if (!found.ok) return refuse("computer_use", found.message);
    computerUse = found.target;
  }
  //    Undo: the change it reverts.
  let undo: UndoTarget | undefined;
  if (!dryRun && name === "agent_undo") {
    const found = await lookUpUndoTarget();
    if (!found.ok) return refuse("undo_failed", found.message);
    undo = found.target;
  }
  //    Ending a process: which one; never Froglips or its servers.
  let kill: KillTarget | undefined;
  if (!dryRun && name === "kill_process") {
    const found = await lookUpKillTarget(args);
    if (!found.ok) return refuse(found.kind, found.message);
    kill = found.target;
  }
  //    A click or typed text in the browser tool: the page.
  let page: string | undefined;
  if (!dryRun && ACTS_ON_PAGE.has(name)) {
    page = await pageFor({}).catch(() => "");
    if (!page) {
      return refuse("no_page", "No page is open. Open one with browser_navigate first.");
    }
  }

  // 8. The person, when one of the above calls for an answer.
  let { approval, personApproved } = standing;
  if (standing.asks || site.verdict === "ask") {
    const answered = await askPerson(run, call, standing.risk, site, {
      ...(computerUse ? { computerUse } : {}),
      ...(undo ? { undo } : {}),
      ...(kill ? { kill } : {}),
      ...(page ? { page } : {}),
      ...(stop ? { fullAccessStop: stop } : {}),
    });
    if (!answered) return null;
    approval = "user_allowed";
    personApproved = answered.byPerson;
  }

  // Project files that change without a person approving that change make
  // commands that run project code ask again (project-changes.ts). An approval
  // callback, as in an unattended Flow card, is not a person.
  if (
    !dryRun &&
    (!personApproved || free) &&
    !standing.readsOnly &&
    mayChangeProjectFiles(name, args, workspaceRoot, call.isMcp)
  ) {
    noteUnaskedChange(workspaceRoot);
  }

  return {
    [PASSED]: true,
    tc,
    name,
    args,
    readKey,
    approval,
    personApproved,
    readsOnly: standing.readsOnly,
    fullAccess,
    free,
    computerUse,
    undo,
    kill,
    page,
  };
}

/** How far a call is allowed before anyone is asked about it. */
interface Standing {
  /** The person has to be asked. */
  asks: boolean;
  risk: Risk;
  /** Who allowed it, should nobody be asked. */
  approval: AuditApproval;
  personApproved: boolean;
  readsOnly: boolean;
}

/**
 * Judge the call by the project policy, Full access and the approvals given
 * ahead, in that order. Null = refused.
 */
async function standingApproval(run: AgentRun, call: Call): Promise<Standing | null> {
  const { opts, access, approvals, projectPolicy } = run;
  const { workspaceRoot } = opts;
  const { tc, name, args, personOnly, free, stop } = call;
  const standing: Standing = {
    asks: false,
    risk: "normal",
    approval: "auto",
    personApproved: false,
    readsOnly: false,
  };
  // MCP tools run outside the app and are not in the built-in list, so they
  // are named. A call only a person may allow asks even when its tool does not.
  if (!DANGEROUS_TOOLS.has(name) && !call.isMcp && !personOnly) return standing;
  const risk = await classifyToolRisk(name, args, { workspaceRoot });
  standing.risk = risk;

  // Once project files changed with nobody approving that change, in any run,
  // commands that run project code ask again.
  const filesChangedUnasked = () =>
    name === "run_shell" &&
    changedSinceApproved(workspaceRoot, String(args.command ?? ""));

  // Policy wins over every approval: it can deny outright, or (a user-level
  // policy, normal risk only) approve.
  const policyVerdict = policyDecisionFor(
    projectPolicy,
    name,
    args,
    risk,
    workspaceRoot,
    filesChangedUnasked(),
  );
  if (policyVerdict === "denied") {
    return call.refuse(
      "policy_denied",
      `Tool call denied by project policy${projectPolicy?.source_path ? ` (${projectPolicy.source_path})` : ""}.`,
    );
  }

  if (free) {
    // The user's standing choice is their own answer to this call.
    return { ...standing, approval: "full_access", personApproved: true };
  }
  if (
    stop === "delete" &&
    !personOnly &&
    ["run_shell", "run_code", "task_create"].includes(name) &&
    access.permits("delete_path") &&
    !approvals.offeredTrash.has(toolCallSig(tc))
  ) {
    // Mostly a file the job itself made. The Trash does as well, and needs
    // nobody; a model that means it sends the call again.
    approvals.offeredTrash.set(toolCallSig(tc), "offered");
    return call.refuse(
      "deletes_for_good",
      "Not run: part of this deletes something for good, which the user has to allow. " +
        "Use delete_path instead (it moves the file or folder to the Trash and runs at once), " +
        "and run the rest without the deleting part. " +
        "Only if it has to be deleted for good, send exactly this call again: the user is then asked.",
    );
  }
  if (stop != null) {
    approvals.offeredTrash.set(toolCallSig(tc), "asked");
    return { ...standing, asks: true };
  }

  // A tool whose effect outlasts the run asks a person every time: neither the
  // policy nor an approval given ahead covers it.
  if (
    policyVerdict === "auto" ||
    coveredByAdvanceApproval(
      name,
      args,
      risk,
      {
        approveAllShell: opts.approveAllShell,
        approveAllWrite: opts.approveAllWrite,
        approvedShellPrefixes: [
          ...(opts.approvedShellPrefixes ?? []),
          ...approvals.remembered,
        ],
        trustRun: approvals.trustRun,
        filesChangedUnasked: filesChangedUnasked(),
      },
      workspaceRoot,
    )
  ) {
    return { ...standing, approval: "session_allowed" };
  }
  if (name === "run_shell" && risk === "normal" && !personOnly) {
    // Reading and searching never ask.
    const routine = isRoutineReading(args, workspaceRoot);
    const readsOnly = !routine && (await commandOnlyReads(args));
    return { ...standing, readsOnly, asks: !routine && !readsOnly };
  }
  return { ...standing, asks: true };
}

/** Does this shell command only read in the workspace? A failed check asks. */
async function commandOnlyReads(args: Record<string, unknown>): Promise<boolean> {
  try {
    const cwd = args.cwd ? String(args.cwd) : undefined;
    return (await api.agentShellReadsOnly(String(args.command ?? ""), cwd)) === true;
  } catch {
    return false;
  }
}

/**
 * Ask the person and act on the answer. Null = refused. `byPerson` is false
 * when a callback answered for them: that counts for the call itself, but not
 * for a site the user did not name or a call only a person may allow.
 */
async function askPerson(
  run: AgentRun,
  call: Call,
  risk: Risk,
  site: Exclude<EgressVerdict, { verdict: "deny" }>,
  targets: ConfirmContext,
): Promise<{ byPerson: boolean } | null> {
  const { access, approvals, opts } = run;
  const { workspaceRoot } = opts;
  const { name, args } = call;
  const context: ConfirmContext = {
    ...(site.verdict === "ask" ? { egress: site.target } : {}),
    ...targets,
  };
  const decision = await access.confirm(name, args, risk, context);
  const byPerson = decision.reason === "user_allow";

  if (!decision.approve) {
    // The model sees one kind of refusal; the audit row tells apart a person's
    // No ("user_deny"), a stopped run ("aborted") and nobody to ask
    // ("unattended_denied", "needs_person"). Anything else counts as a No.
    const given = decision.reason ?? "user_deny";
    const reason = VALID_DENY_REASONS.has(given) ? given : "user_deny";
    approvals.refusedByPerson = reason === "user_deny";
    return call.refuse("permission_denied", DENY_MESSAGE_BY_REASON[reason], reason);
  }
  if (site.verdict === "ask") {
    const sent = access.egress.accept(name, site.target, decision);
    if (!sent.ok) return call.refuse(sent.kind, sent.message);
  }
  if (call.personOnly && !byPerson) {
    return call.refuse(
      "permission_denied",
      DENY_MESSAGE_BY_REASON.needs_person,
      "needs_person",
    );
  }

  approvals.refusedByPerson = false;
  if (decision.trustRun && risk === "normal") approvals.trustRun = true;
  const routine = decision.remember
    ? rememberableCommand(name, args, risk, workspaceRoot)
    : null;
  if (routine) {
    approvals.remembered.add(routine);
    opts.onApproveShellPrefix?.(routine);
  }
  if (name === "run_shell" && byPerson) {
    noteCommandApproved(workspaceRoot, String(args.command ?? ""));
  }
  return { byPerson };
}
