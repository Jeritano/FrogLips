/* When a permitted call may skip confirmation: project policy and approvals
 * given in advance, for normal-risk calls only. */

import type { ProjectPolicy } from "../../types";
import { foldPath } from "../protected-paths";
import {
  CU_SCREENSHOT_TOOL,
  IRREVERSIBLE_TOOLS,
  OUTLIVES_RUN_TOOLS,
  SHELL_TOOL,
} from "./dispatch";
import {
  approvedByList,
  cwdStaysInProject,
  routineCommand,
} from "./shell-approvals";
import { personOnlyReason } from "./person-only";
import { isFileTool, toolTargets } from "./tool-targets";
import type { Risk } from "./types";

/** "denied" = refuse, "auto" = the user's own policy approves it. */
export type PolicyVerdict = "auto" | "needs-confirm" | "denied";

/**
 * Tools that run whatever code they are given or point to (launching an app
 * runs that app's code outside the sandbox). No policy entry, session switch
 * or per-run approval covers them; `run_shell` is the one exception, and only
 * for the routine commands in shell-approvals.ts.
 */
const RUNS_ARBITRARY_CODE = new Set([
  SHELL_TOOL,
  "run_code",
  "task_create",
  "applescript_run",
  "open_app",
]);

/**
 * Tools that capture the screen. Every capture asks: no policy entry, session
 * switch or per-run approval covers them.
 */
const CAPTURES_SCREEN = new Set([CU_SCREENSHOT_TOOL, "screenshot"]);

/** ASCII-only lower-casing, for allow rules (a fold never widens an approval). */
const asciiLower = (s: string) =>
  s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * How a rule compares names: `deny` the way macOS does (canonical
 * decomposition and full case folding, `foldPath`), `allow` by ASCII case
 * only. Same as `Fold` in src-tauri/src/policy.rs.
 */
export type PolicyFold = "deny" | "allow";

const FOLDS: Record<PolicyFold, (s: string) => string> = {
  deny: foldPath,
  allow: asciiLower,
};

/**
 * Match one policy path pattern against one form of a path. Keep in step with
 * `matches_pattern` in src-tauri/src/policy.rs. Case is ignored because macOS
 * file names ignore it; a deny rule also matches every other spelling macOS
 * treats as the same name.
 *
 *   `dir/`     that folder and everything under it
 *   `*.ext`    file-name suffix
 *   `a/b*`     prefix
 *   `name`     the whole path, or the file name
 */
export function matchesPolicyPattern(
  path: string,
  pattern: string,
  how: PolicyFold = "allow",
): boolean {
  if (!pattern) return false;
  if (pattern === "*") return true;
  const fold = FOLDS[how];
  path = fold(path);
  pattern = fold(pattern);
  if (pattern.endsWith("/")) {
    const dir = pattern.slice(0, -1);
    if (!dir) return true;
    if (path === dir) return true;
    if (path.split("/").includes(dir)) return true;
    return path.startsWith(`${dir}/`);
  }
  if (pattern.startsWith("*")) {
    const suffix = pattern.slice(1);
    const base = path.split("/").pop() ?? path;
    return base.endsWith(suffix) || path.endsWith(suffix);
  }
  if (pattern.endsWith("*")) {
    return path.startsWith(pattern.slice(0, -1));
  }
  if (path === pattern) return true;
  const base = path.split("/").pop() ?? path;
  return base === pattern;
}

/**
 * Lexically collapse `.`/`..` segments (mirrors `lexically_normalize` in
 * policy.rs) so a `..` can't satisfy an allow rule or dodge a deny rule. The
 * native layer canonicalizes for real before any write.
 */
export function normalizePolicyPath(path: string): string {
  const isAbs = path.startsWith("/");
  const out: string[] = [];
  for (const seg of path.split(/[\\/]+/)) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return (isAbs ? "/" : "") + out.join("/");
}

/**
 * The ways one target may be written: as given, absolute, relative to the
 * workspace, and with the home folder as `~`. A rule may use any of them.
 */
function pathForms(raw: string, workspaceRoot: string | null): string[] {
  const root = workspaceRoot ? normalizePolicyPath(workspaceRoot) : null;
  const norm = normalizePolicyPath(raw);
  const forms = new Set([norm]);
  if (root && !norm.startsWith("/") && !norm.startsWith("~")) {
    forms.add(normalizePolicyPath(`${root}/${raw}`));
  }
  const tilde = (p: string) => p.replace(/^\/Users\/[^/]+(?=\/|$)/i, "~");
  for (const r of root ? [root, tilde(root)] : []) {
    for (const f of [...forms]) {
      if (f.startsWith(`${r}/`)) forms.add(f.slice(r.length + 1));
    }
  }
  for (const f of [...forms]) forms.add(tilde(f));
  return [...forms];
}

/**
 * Deny rules apply at any depth: `infra/prod/` also covers `x/infra/prod/y`.
 * When the call takes a whole folder away (`removes`), a rule for something
 * inside that folder counts too.
 */
function deniedByPattern(
  forms: string[],
  pattern: string,
  removes: boolean,
): boolean {
  const pat = pattern.replace(/^\.\//, "");
  const target = foldPath(pat).replace(/\/?\*?$/, "");
  return forms.some((f) => {
    const segs = f.split("/");
    return segs.some((_, i) => {
      const tail = segs.slice(i).join("/");
      return (
        matchesPolicyPattern(tail, pat, "deny") ||
        (removes && tail !== "" && target.startsWith(`${foldPath(tail)}/`))
      );
    });
  });
}

/** Approve rules are read from the workspace root and never reach outside it. */
function allowedByPattern(
  raw: string,
  forms: string[],
  pattern: string,
  workspaceRoot: string | null,
): boolean {
  if (workspaceRoot && !/^[/~]/.test(pattern)) {
    const relative = forms.filter((f) => !/^[/~]/.test(f));
    if (relative.length === 0) return false;
  }
  const pat = pattern.replace(/^\.\//, "");
  return raw !== "" && forms.some((f) => matchesPolicyPattern(f, pat));
}

/**
 * True when the loaded policy did not come from the user's own config, i.e. it
 * was found inside the open project (`.froglips/policy.json`). Whoever wrote
 * the project wrote that file, so it may restrict but never approve.
 */
export function isRepoLocalPolicy(policy: ProjectPolicy): boolean {
  const sp = (policy.source_path ?? "").toLowerCase();
  return sp.includes("/.froglips/") || sp.includes("\\.froglips\\");
}

/** Irreversible tools, tools whose effect outlasts the run, and calls that
 *  reach further than their tool normally may: a person answers each one. */
function asksEveryTime(fnName: string, args: Record<string, unknown>): boolean {
  return (
    IRREVERSIBLE_TOOLS.has(fnName) ||
    OUTLIVES_RUN_TOOLS.has(fnName) ||
    personOnlyReason(fnName, args) != null
  );
}

/**
 * Consult the active project policy for a tool call.
 *
 * Deny rules come first and apply to every path the call writes or removes,
 * for every tool that changes files. A call whose files cannot be determined
 * is refused while deny rules exist. Only a user-level policy can return
 * "auto", and only for a normal-risk call of a tool whose effect ends with the
 * run.
 */
export function policyDecisionFor(
  policy: ProjectPolicy | null | undefined,
  fnName: string,
  args: Record<string, unknown>,
  risk: Risk = "normal",
  workspaceRoot: string | null = null,
  filesChangedUnasked = false,
): PolicyVerdict {
  if (!policy) return "needs-confirm";
  const { writes, complete } = toolTargets(fnName, args);

  const deny = policy.denied_write_paths ?? [];
  if (deny.length > 0) {
    if (!complete) return "denied";
    const removes = fnName === "delete_path" || fnName === "move_path";
    const hit = writes.some((w) => {
      const forms = pathForms(w, workspaceRoot);
      return deny.some((p) => deniedByPattern(forms, p, removes));
    });
    if (hit) return "denied";
  }

  if (isRepoLocalPolicy(policy)) return "needs-confirm";
  if (risk !== "normal" || asksEveryTime(fnName, args)) {
    return "needs-confirm";
  }
  if (fnName === SHELL_TOOL) {
    const command = String(args.command ?? "");
    if (mayRunRewrittenCode(command, workspaceRoot, filesChangedUnasked)) {
      return "needs-confirm";
    }
    return approvedByList(command, policy.allowed_shell_prefixes, workspaceRoot)
      ? "auto"
      : "needs-confirm";
  }
  if (RUNS_ARBITRARY_CODE.has(fnName) || CAPTURES_SCREEN.has(fnName)) {
    return "needs-confirm";
  }
  if (policy.auto_approve_dangerous_tools?.includes(fnName)) return "auto";
  const allow = policy.allowed_write_paths ?? [];
  if (
    allow.length > 0 &&
    isFileTool(fnName) &&
    complete &&
    writes.every((w) => {
      if (w.split("/").includes("..")) return false;
      const forms = pathForms(w, workspaceRoot);
      return allow.some((p) => allowedByPattern(w, forms, p, workspaceRoot));
    })
  ) {
    return "auto";
  }
  return "needs-confirm";
}

/** Approvals the user has given ahead of time. */
export interface AdvanceApprovals {
  approveAllShell?: boolean;
  approveAllWrite?: boolean;
  approvedShellPrefixes?: readonly string[];
  /** "Allow remaining actions for this task", this run only. */
  trustRun?: boolean;
  /** This run has already changed files with nobody approving that change. */
  filesChangedUnasked?: boolean;
}

/**
 * True when a run that changed files with no prompt may not run this command
 * without asking: it runs project code (tests, builds, scripts), which the run
 * may just have rewritten. Approvals given ahead of time, remembered commands
 * and policy entries were given for the project as it was.
 */
function mayRunRewrittenCode(
  command: string,
  workspaceRoot: string | null,
  filesChangedUnasked: boolean | undefined,
): boolean {
  if (!filesChangedUnasked) return false;
  return routineCommand(command, workspaceRoot)?.runsProjectCode !== false;
}

/**
 * True when this call may change files in the project with content nobody
 * reviewed: file tools, code, MCP tools and non-routine commands. A routine
 * command runs the project's code as it already is.
 */
export function mayChangeProjectFiles(
  fnName: string,
  args: Record<string, unknown>,
  workspaceRoot: string | null,
  isMcp: boolean,
): boolean {
  if (isMcp || isFileTool(fnName)) return true;
  if (fnName === SHELL_TOOL) {
    return routineCommand(String(args.command ?? ""), workspaceRoot) == null;
  }
  return RUNS_ARBITRARY_CODE.has(fnName);
}

/**
 * True when an advance approval covers this call. Irreversible tools, tools
 * whose effect outlasts the run, screen captures and anything above normal
 * risk are never covered.
 */
export function coveredByAdvanceApproval(
  fnName: string,
  args: Record<string, unknown>,
  risk: Risk,
  given: AdvanceApprovals,
  workspaceRoot: string | null = null,
): boolean {
  if (risk !== "normal" || asksEveryTime(fnName, args)) {
    return false;
  }
  if (fnName === SHELL_TOOL) {
    const command = String(args.command ?? "");
    const routine = routineCommand(command, workspaceRoot);
    if (!routine) return false;
    // A routine command run in another folder reads, or builds, another project.
    if (args.cwd != null && !cwdStaysInProject(String(args.cwd), workspaceRoot)) {
      return false;
    }
    if (mayRunRewrittenCode(command, workspaceRoot, given.filesChangedUnasked)) {
      return false;
    }
    return (
      given.approveAllShell === true ||
      approvedByList(command, given.approvedShellPrefixes, workspaceRoot) ||
      // The per-run approval was given for the task, not for code the task
      // may have just written, so it covers reading commands only.
      (given.trustRun === true && !routine.runsProjectCode)
    );
  }
  if (RUNS_ARBITRARY_CODE.has(fnName) || CAPTURES_SCREEN.has(fnName)) return false;
  if (given.approveAllWrite && isFileTool(fnName)) return true;
  return given.trustRun === true;
}

/** True for one plain reading command inside the project ("git status"): the
 *  native side limits it to what the read tools may read, so it never asks. */
export function isRoutineReading(
  args: Record<string, unknown>,
  workspaceRoot: string | null,
): boolean {
  if (args.cwd != null && !cwdStaysInProject(String(args.cwd), workspaceRoot)) {
    return false;
  }
  const routine = routineCommand(String(args.command ?? ""), workspaceRoot);
  return routine != null && !routine.runsProjectCode;
}

/**
 * What "also approve … this session" would remember for this call, or null
 * when the command has to be confirmed every time.
 */
export function rememberableCommand(
  fnName: string,
  args: Record<string, unknown>,
  risk: string,
  workspaceRoot: string | null = null,
): string | null {
  if (fnName !== SHELL_TOOL || risk !== "normal") return null;
  return routineCommand(String(args.command ?? ""), workspaceRoot)?.key ?? null;
}
