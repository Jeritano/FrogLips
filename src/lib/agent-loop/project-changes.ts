/* Projects whose files were changed with nobody approving that change, and the
 * commands the user approved again since. Shared by every run, subagent and
 * Flow card in a project, and kept across restarts: approvals given ahead of
 * time (session, approve-all, policy) were given for the project as it was. */

import { routineCommand } from "./shell-approvals";

const STORE_KEY = "froglips.agent.unaskedProjectChanges.v1";
const MAX_PROJECTS = 64;
const MAX_COMMANDS = 64;

/** Project -> commands the user approved since its last unasked change. */
type ChangeMap = Map<string, Set<string>>;

let record: ChangeMap | null = null;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function load(): ChangeMap {
  if (record) return record;
  record = new Map();
  try {
    const raw = storage()?.getItem(STORE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [project, cmds] of Object.entries(parsed as object)) {
        const list = Array.isArray(cmds)
          ? cmds.filter((c): c is string => typeof c === "string")
          : [];
        record.set(project, new Set(list.slice(0, MAX_COMMANDS)));
      }
    }
  } catch {
    /* unreadable: start empty */
  }
  return record;
}

function save(): void {
  const r = load();
  while (r.size > MAX_PROJECTS) r.delete(r.keys().next().value!);
  try {
    storage()?.setItem(
      STORE_KEY,
      JSON.stringify(Object.fromEntries([...r].map(([p, c]) => [p, [...c]]))),
    );
  } catch {
    /* kept for this app session only */
  }
}

function projectKey(workspaceRoot: string | null | undefined): string {
  return (workspaceRoot ?? "").replace(/\/+$/, "");
}

/** What a command is approved under: its routine form, else its own text. */
function commandKey(command: string, workspaceRoot: string | null): string {
  return routineCommand(command, workspaceRoot)?.key ?? command.trim();
}

/** Files in the project changed with nobody approving that change. */
export function noteUnaskedChange(workspaceRoot: string | null): void {
  const r = load();
  const key = projectKey(workspaceRoot);
  r.delete(key);
  r.set(key, new Set());
  save();
}

/** A person approved this command after seeing it. */
export function noteCommandApproved(
  workspaceRoot: string | null,
  command: string,
): void {
  const cmds = load().get(projectKey(workspaceRoot));
  if (!cmds) return;
  cmds.add(commandKey(command, workspaceRoot));
  while (cmds.size > MAX_COMMANDS) cmds.delete(cmds.values().next().value!);
  save();
}

/**
 * True when files in the project changed unasked and nobody has approved this
 * command since, so approvals given ahead of time do not cover it.
 */
export function changedSinceApproved(
  workspaceRoot: string | null,
  command: string,
): boolean {
  const cmds = load().get(projectKey(workspaceRoot));
  return !!cmds && !cmds.has(commandKey(command, workspaceRoot));
}

/** Forget everything. For tests. */
export function clearProjectChanges(): void {
  record = new Map();
  try {
    storage()?.removeItem(STORE_KEY);
  } catch {
    /* nothing stored */
  }
}
