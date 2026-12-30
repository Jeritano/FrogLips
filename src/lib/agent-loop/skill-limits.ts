import type { Message } from "../../types";
import { hasHiddenChars } from "../hidden-text";

/* ── Claude Skill tool limits ───────────────────────────────────────────────
 *
 * A skill may declare `allowed-tools`. Once the skill is in a run (loaded
 * directly or by a replayed workflow skill, pinned, or replayed from history
 * on resume) the run's tool gate is narrowed
 * to those tools (`narrowPermissions` with `skillToolSet`), intersected with
 * whatever was already allowed. A declared empty list means "no tools beyond
 * the skill meta-tools".
 */

/** Always callable so the model can still list and load skills. */
const SKILL_META_TOOLS = ["load_claude_skill", "list_claude_skills"];

/** Anthropic tool names used in SKILL.md frontmatter → Froglips tool names.
 *  A Map: a declared name matches only these entries, never an inherited
 *  object member such as `constructor` or `__proto__`. */
const ANTHROPIC_TOOL_NAMES: ReadonlyMap<string, readonly string[]> = new Map([
  ["read", ["read_file"]],
  ["write", ["write_file"]],
  ["edit", ["edit_file"]],
  ["multiedit", ["multi_edit"]],
  ["bash", ["run_shell"]],
  ["glob", ["search_files"]],
  ["grep", ["search_files"]],
  ["webfetch", ["web_fetch"]],
  ["websearch", ["web_search"]],
  ["ls", ["list_dir"]],
]);

/** Normalize a declared tool name ("Bash(git:*)" → run_shell). */
function toFroglipsNames(raw: string): readonly string[] {
  const base = raw.replace(/\(.*$/, "").trim();
  if (!base) return [];
  return ANTHROPIC_TOOL_NAMES.get(base.toLowerCase()) ?? [base];
}

/**
 * The tool names a skill declares, as written (a list, or its stored JSON
 * text). Null when it declares none; a declaration that is not a list of
 * names declares no tools, so the limit holds. A name with hidden characters
 * names no tool and is left out.
 */
export function declaredSkillNames(v: unknown): string[] | null {
  if (v == null) return null;
  let list: unknown = v;
  if (typeof v === "string") {
    try {
      list = JSON.parse(v);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.filter((t): t is string => typeof t === "string" && !hasHiddenChars(t.trim()));
}

/** Declared allowed tools as Froglips names, or null when the skill declares
 *  no limit. */
export function declaredSkillTools(v: unknown): string[] | null {
  const names = declaredSkillNames(v);
  if (names == null) return null;
  const out = new Set<string>();
  for (const t of names) for (const n of toFroglipsNames(t)) out.add(n);
  return [...out];
}

/** The tools a skill leaves callable: its declared ones plus the meta-tools. */
export function skillToolSet(declared: readonly string[]): string[] {
  return [...new Set<string>([...declared, ...SKILL_META_TOOLS])];
}

/** The JSON object of a tool result, which may sit inside a data fence. */
function resultObject(content: string): Record<string, unknown> | null {
  try {
    const json = content.trimStart().startsWith("{")
      ? content
      : content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1);
    const r = JSON.parse(json) as unknown;
    return r && typeof r === "object" && !Array.isArray(r)
      ? (r as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Tool limits a tool result brings into the run: a loaded skill's declared
 * tools, including every skill a replayed workflow skill loaded on the way.
 */
export function skillLimitsFromResult(tool: string, content: string): string[][] {
  if (tool !== "load_claude_skill" && tool !== "workflow_invoke_skill") return [];
  const r = resultObject(content);
  if (!r) return [];
  const loads =
    tool === "load_claude_skill"
      ? [r]
      : (Array.isArray(r.steps) ? (r.steps as unknown[]) : []).filter(
          (s): s is Record<string, unknown> =>
            !!s &&
            typeof s === "object" &&
            (s as Record<string, unknown>).tool === "load_claude_skill",
        );
  const out: string[][] = [];
  for (const l of loads) {
    if (l.ok !== true) continue;
    const d = declaredSkillTools(l.allowed_tools);
    if (d) out.push(d);
  }
  return out;
}

/**
 * Tool limits from skills already loaded in this conversation's history,
 * directly or through a replayed workflow skill.
 */
export function skillLimitsInHistory(msgs: readonly Message[]): string[][] {
  const out: string[][] = [];
  for (const m of msgs) {
    if (m.role !== "tool" || !m.tool_name) continue;
    out.push(...skillLimitsFromResult(m.tool_name, m.content ?? ""));
  }
  return out;
}
