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

/** This window's copy, used when the shared store cannot be read or written. */
let record: ChangeMap = new Map();
/** A write to the shared store failed: it may be missing a change made here. */
let storeBehind = false;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function parse(raw: string | null): ChangeMap | null {
  if (raw == null) return new Map();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const out: ChangeMap = new Map();
    for (const [project, cmds] of Object.entries(parsed as object)) {
      const list = Array.isArray(cmds)
        ? cmds.filter((c): c is string => typeof c === "string")
        : [];
      out.set(project, new Set(list.slice(0, MAX_COMMANDS)));
    }
    return out;
  } catch {
    return null;
  }
}

/** Both records at once: a project changed in either counts as changed, and
 *  a command counts as approved again only where both say so. */
function stricter(a: ChangeMap, b: ChangeMap): ChangeMap {
  const out: ChangeMap = new Map(a);
  for (const [project, cmds] of b) {
    const mine = out.get(project);
    out.set(
      project,
      mine ? new Set([...cmds].filter((c) => mine.has(c))) : new Set(cmds),
    );
  }
  return out;
}

/** The record as every window last saved it, read fresh on each call so a
 *  change made in another window counts here at once. */
function load(): ChangeMap {
  const s = storage();
  if (!s) return record;
  let stored: ChangeMap | null;
  try {
    stored = parse(s.getItem(STORE_KEY));
  } catch {
    stored = null;
  }
  if (stored) record = storeBehind ? stricter(record, stored) : stored;
  return record;
}

/** Write `r`, which was read by `load()` just before and changed in place. */
function save(r: ChangeMap): void {
  while (r.size > MAX_PROJECTS) r.delete(r.keys().next().value!);
  record = r;
  const s = storage();
  if (!s) return;
  try {
    s.setItem(
      STORE_KEY,
      JSON.stringify(Object.fromEntries([...r].map(([p, c]) => [p, [...c]]))),
    );
    storeBehind = false;
  } catch {
    // Kept in this window from now on, so the change is not lost here.
    storeBehind = true;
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
  save(r);
}

/** A person approved this command after seeing it. */
export function noteCommandApproved(
  workspaceRoot: string | null,
  command: string,
): void {
  const r = load();
  const cmds = r.get(projectKey(workspaceRoot));
  if (!cmds) return;
  cmds.add(commandKey(command, workspaceRoot));
  while (cmds.size > MAX_COMMANDS) cmds.delete(cmds.values().next().value!);
  save(r);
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
  storeBehind = false;
  try {
    storage()?.removeItem(STORE_KEY);
  } catch {
    /* nothing stored */
  }
}
