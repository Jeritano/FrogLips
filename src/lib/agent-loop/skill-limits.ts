import type { Message } from "../../types";

/* ── Claude Skill tool limits ───────────────────────────────────────────────
 *
 * A skill may declare `allowed-tools`. Once the skill is in a run (loaded,
 * pinned, or replayed from history on resume) the run's tool gate is narrowed
 * to those tools, intersected with whatever was already allowed. A declared
 * empty list means "no tools beyond the skill meta-tools".
 */

/** Always callable so the model can still list and load skills. */
export const SKILL_META_TOOLS = ["load_claude_skill", "list_claude_skills"];

/** Anthropic tool names used in SKILL.md frontmatter → Froglips tool names. */
const ANTHROPIC_TOOL_NAMES: Record<string, string[]> = {
  read: ["read_file"],
  write: ["write_file"],
  edit: ["edit_file"],
  multiedit: ["multi_edit"],
  bash: ["run_shell"],
  glob: ["search_files"],
  grep: ["search_files"],
  webfetch: ["web_fetch"],
  websearch: ["web_search"],
  ls: ["list_dir"],
};

/** Normalize a declared tool name ("Bash(git:*)" → run_shell). */
function toFroglipsNames(raw: string): string[] {
  const base = raw.replace(/\(.*$/, "").trim();
  if (!base) return [];
  return ANTHROPIC_TOOL_NAMES[base.toLowerCase()] ?? [base];
}

/** Declared allowed tools, or null when the skill declares no limit. */
export function declaredSkillTools(v: unknown): string[] | null {
  if (typeof v === "string") {
    try {
      return declaredSkillTools(JSON.parse(v));
    } catch {
      return null;
    }
  }
  if (!Array.isArray(v)) return null;
  const out = new Set<string>();
  for (const t of v) {
    if (typeof t === "string") for (const n of toFroglipsNames(t)) out.add(n);
  }
  return [...out];
}

/** Narrow `current` (null = unrestricted) to a skill's declared tools. */
export function narrowForSkill(
  current: Set<string> | null,
  declared: string[],
): Set<string> {
  const allowed = new Set<string>([...declared, ...SKILL_META_TOOLS]);
  return current
    ? new Set([...current].filter((t) => allowed.has(t)))
    : allowed;
}

/**
 * Tool limits from skills already loaded in this conversation's history:
 * every successful `load_claude_skill` result that declared allowed tools.
 */
export function skillLimitsInHistory(msgs: readonly Message[]): string[][] {
  const out: string[][] = [];
  for (const m of msgs) {
    if (m.role !== "tool" || m.tool_name !== "load_claude_skill") continue;
    try {
      // The body may be wrapped in a data fence; read the JSON object inside.
      const c = m.content ?? "";
      const json = c.trimStart().startsWith("{")
        ? c
        : c.slice(c.indexOf("{"), c.lastIndexOf("}") + 1);
      const r = JSON.parse(json) as { ok?: boolean; allowed_tools?: unknown };
      if (!r?.ok) continue;
      const d = declaredSkillTools(r.allowed_tools);
      if (d) out.push(d);
    } catch {
      /* not a skill result we can read: no limit taken from it */
    }
  }
  return out;
}
