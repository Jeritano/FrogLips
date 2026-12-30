import type { Message, ProjectPolicy } from "../../../types";
import { logDiag } from "../../diagnostics";
import { api } from "../../tauri-api";
import { isRepoLocalPolicy } from "../approvals";
import { EgressGuard, openEgressState, type EgressState } from "../egress";
import {
  isToolPermitted,
  narrowPermissions,
  resolvePermissions,
  withSavedSwitches,
  type SavedSwitches,
  type ToolPermissions,
} from "../permissions";
import { skillToolSet } from "../skill-limits";
import type { TOOLS } from "../tools";
import type { AgentRunOptions } from "../types";
import { settleOnAbort } from "./abort";

/**
 * What a run may call, and what it may send where. The permissions and the
 * site guard are also handed to `executeTool`, so every route to a tool obeys
 * them. Loading a skill that declares its tools narrows the permissions for
 * the rest of the run; nothing widens them.
 */
export class RunAccess {
  /** The caller's switches plus the saved Skills & Tools ones, which apply
   *  whatever the caller passed. */
  readonly switches: ReturnType<typeof withSavedSwitches<AgentRunOptions>>;
  readonly egressState: EgressState;
  readonly egress: EgressGuard;
  private allowed: ToolPermissions;
  private known: typeof TOOLS = [];
  private offered: typeof TOOLS = [];

  constructor(
    private readonly opts: AgentRunOptions,
    saved: SavedSwitches | null,
    /** The chat so far, as the caller gave it. */
    incoming: Message[],
  ) {
    this.switches = withSavedSwitches(opts, saved);
    this.allowed = resolvePermissions(this.switches);
    this.egressState = openEgressState(opts, incoming);
    this.egress = new EgressGuard(
      this.egressState,
      () => (this.hasFullAccess() ? { mode: "allow" } : opts.egressPolicy),
      this.confirm,
    );
  }

  get permissions(): ToolPermissions {
    return this.allowed;
  }

  /** The tools offered to the model: exactly the ones the run may call. */
  get tools(): typeof TOOLS {
    return this.offered;
  }

  permits(tool: string): boolean {
    return isToolPermitted(this.allowed, tool);
  }

  /** Offer those of `all` the run may call. An allowlist applies to MCP tools
   *  too (`mcp__server__tool` must be listed). */
  offer(all: typeof TOOLS): void {
    this.known = all;
    this.offered = all.filter((t) => this.permits(t.function.name));
  }

  /** Keep only the tools a skill declares, of those the run already has. The
   *  skill tools themselves stay, so the model can still load others. */
  narrowTo(declared: readonly string[]): void {
    this.allowed = narrowPermissions(this.allowed, skillToolSet(declared));
    this.offer(this.known);
  }

  /** The user's Full access choice as it stands now. */
  readonly hasFullAccess = (): boolean => this.opts.fullAccess?.() === true;

  /** Ask the person. Every question names the run and is withdrawn when the
   *  run stops, so a stopped run never leaves a window waiting. */
  readonly confirm: AgentRunOptions["requestConfirmation"] = (
    toolName,
    args,
    risk,
    context,
  ) =>
    settleOnAbort(
      this.opts.requestConfirmation(toolName, args, risk, {
        ...context,
        origin: this.opts.origin,
        signal: this.opts.signal,
      }),
      this.opts.signal,
      { approve: false, reason: "aborted" },
    );
}

/**
 * The project policy: the one the caller gave (tests, subagents), else the one
 * of the workspace. `api.policyLoad` returns null both for "no policy file" and
 * for one that is unreadable, invalid or not trusted; the native side
 * (policy::load_for_cwd) reports the latter in the diagnostics. When the call
 * itself fails the run goes on without a policy, so that is reported here: a
 * deny rule that is not in effect must not look like no rule at all.
 */
export async function loadProjectPolicy(
  opts: AgentRunOptions,
): Promise<ProjectPolicy | null> {
  let policy = opts.projectPolicy;
  if (policy === undefined) {
    policy = null;
    if (opts.workspaceRoot) {
      try {
        policy = await api.policyLoad(opts.workspaceRoot);
      } catch (e) {
        logDiag({
          level: "warn",
          source: "policy",
          message:
            `policy load failed for ${opts.workspaceRoot} — proceeding with NO project policy ` +
            `(any deny rules are NOT in effect this run)`,
          detail: { error: e instanceof Error ? e.message : String(e) },
        });
      }
    }
  }

  // A repo-supplied `.froglips/policy.json` is attacker-controllable: opening
  // a file in a hostile repo activates it. Surface a visible warning so the
  // user knows a repo policy is in effect; its auto-approve entries are
  // ignored downstream in policyDecisionFor.
  if (policy && isRepoLocalPolicy(policy)) {
    const hasAutoApprove = (policy.auto_approve_dangerous_tools?.length ?? 0) > 0;
    logDiag({
      level: "warn",
      source: "agent-policy",
      message:
        `A repo-supplied policy is in effect (${policy.source_path ?? "unknown path"}). ` +
        (hasAutoApprove
          ? "Its auto-approve list is being IGNORED — repo-local policies cannot auto-approve dangerous tools."
          : "Repo-local policies cannot auto-approve dangerous tools."),
      detail: { source_path: policy.source_path ?? null },
    });
  }
  return policy;
}
