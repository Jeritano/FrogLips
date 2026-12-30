import { logDiag } from "../../diagnostics";
import { api } from "../../tauri-api";
import type { Message } from "../../../types";
import { declaredSkillTools } from "../skill-limits";
import { sanitizePromptLine, stripHiddenChars } from "../untrusted-fence";

/**
 * Stub-prompt header inserted into the system context when at least one
 * non-pinned Claude Skill is enabled. The translation glossary is the
 * core payload: Anthropic SKILL.md packages reference upstream tool
 * names (Read, Write, Bash, …) that don't exist in Froglips's dispatch
 * table, so we tell the model what to call instead.
 *
 * Kept as a module-level constant rather than computed-per-run so the
 * test suite can assert against a stable string and the prompt cache
 * upstream sees a steady prefix across turns.
 */
const CLAUDE_SKILLS_STUB_HEADER =
  "You have access to imported Claude Skills. Each is a markdown instruction set the user has imported into Froglips.\n\n" +
  "Tool-name translation (Anthropic tool names → Froglips tool names that exist in your current allowlist):\n" +
  "  Read → read_file\n" +
  "  Write → write_file\n" +
  "  Edit → edit_file\n" +
  "  MultiEdit → multi_edit\n" +
  "  Bash → run_shell\n" +
  "  Glob → search_files (use glob arg)\n" +
  "  Grep → search_files (use pattern arg)\n" +
  "  WebFetch → web_fetch\n" +
  "  WebSearch → web_search\n";
/** Added to the translation list only for a run that may use the Flow scratchpad. */
const CLAUDE_SKILLS_STUB_SCRATCHPAD_LINE =
  "  TodoWrite → workflow_set (not a perfect mapping; use scratchpad)\n";
const CLAUDE_SKILLS_STUB_FOOTER =
  "\nWhen a skill body references one of the above Anthropic tool names, call the Froglips equivalent instead.";

/** Longest skill description placed in the system prompt. */
export const SKILL_DESCRIPTION_MAX = 300;

/** What injecting imported skills put into a run. */
export interface SkillContext {
  /** Some imported skill text was placed in the prompt. */
  injected: boolean;
  /** Union of the tools the injected pinned skills declare; null = no limit. */
  pinnedLimit: string[] | null;
}

/**
 * Inject Claude Skills context into `msgs` immediately after the main
 * system prompt (index 1) and before any user / assistant content.
 *
 * Layout produced (top → bottom):
 *   [0] main system prompt   (already unshifted by caller)
 *   [1] stub catalog        (when non-pinned enabled skills exist and the
 *                            run may call load_claude_skill)
 *   [2..] pinned-body system messages, one per pinned skill, in enabled-
 *         list order
 *   [next] pre-existing user/assistant history
 *
 * Rationale: the stub is a catalog the model reaches for via
 * load_claude_skill; pinned bodies are authoritative reference text the
 * user has explicitly elevated. Keeping pinned bodies immediately above
 * the conversation history (and the eventual user-profile injection)
 * makes them feel like the most-recent system context the model should
 * obey, while still living BELOW any user-profile injection appended
 * later.
 *
 * IPC failures are non-fatal — we log a diag and return. The runner
 * continues without skill context rather than crashing the chat.
 */
export async function injectClaudeSkillsContext(
  msgs: Message[],
  conversationId: number,
  {
    catalog,
    scratchpad,
    pinnedBodies,
  }: { catalog: boolean; scratchpad: boolean; pinnedBodies: boolean },
): Promise<SkillContext> {
  let enabled: Awaited<ReturnType<typeof api.claudeSkillList>>;
  try {
    enabled = await api.claudeSkillList(true);
  } catch (e) {
    logDiag({
      level: "warn",
      source: "claude-skills",
      message:
        "claude_skill_list failed at chat start — continuing without skill context",
      detail: { error: e instanceof Error ? e.message : String(e) },
    });
    return { injected: false, pinnedLimit: null };
  }
  if (!enabled || enabled.length === 0) {
    return { injected: false, pinnedLimit: null };
  }
  // Union of the tool limits declared by injected pinned skills (null = none).
  let pinnedLimit: string[] | null = null;

  // Pinned bodies go only to runs that ask for them; elsewhere a pinned
  // skill is listed with the rest.
  const pinned = pinnedBodies ? enabled.filter((s) => s.pinned) : [];
  // The list of other skills only helps a run that may load them.
  const nonPinned = catalog ? enabled.filter((s) => !pinned.includes(s)) : [];

  // Insert position: directly after the main system prompt that the
  // caller just unshifted. Using `splice` instead of `unshift` keeps the
  // main sysMsg at index 0 (where downstream context-budget logic
  // expects the canonical system rules) and slots the skill context
  // between rules and user history.
  let insertAt = 1;
  let injected = false;

  // Stub first so pinned-body messages slot above it (closer to user
  // history). Pinned reference text reads more authoritatively when
  // adjacent to the turn the model is answering.
  if (nonPinned.length > 0) {
    // Descriptions come from imported files: one plain line each.
    const bullets = nonPinned
      .map(
        (s) =>
          `  - ${s.name}: ${sanitizePromptLine(s.description, SKILL_DESCRIPTION_MAX)}`,
      )
      .join("\n");
    const stub =
      CLAUDE_SKILLS_STUB_HEADER +
      (scratchpad ? CLAUDE_SKILLS_STUB_SCRATCHPAD_LINE : "") +
      `${CLAUDE_SKILLS_STUB_FOOTER}\n\n` +
      `Available skills:\n${bullets}\n\n` +
      "Call list_claude_skills() to refresh this list, load_claude_skill(name) to read the full instructions on demand.";
    msgs.splice(insertAt, 0, {
      conversation_id: conversationId,
      role: "system",
      content: stub,
    });
    insertAt += 1;
    injected = true;
  }

  // Pinned-skill bodies — one combined system message with per-skill
  // separators. Keeping it to a single message bounds the system-prompt
  // count for downstream context-budget tracking. A `get` failure for
  // one skill skips that skill but still emits the others.
  if (pinned.length > 0) {
    const parts: string[] = [];
    for (const s of pinned) {
      try {
        const row = await api.claudeSkillGet(s.name);
        if (!row || !row.enabled) continue;
        // The limit is taken before the body goes in, so a body never
        // reaches the run without the limit it declares.
        const declared = declaredSkillTools(row.allowed_tools_json);
        if (declared) pinnedLimit = [...(pinnedLimit ?? []), ...declared];
        // Pinned bodies are instructions the user chose; hidden characters
        // would make them read differently to the model than on screen.
        parts.push(
          `\n\n--- Claude Skill: ${row.name} ---\n${stripHiddenChars(row.body_md)}`,
        );
      } catch (e) {
        logDiag({
          level: "warn",
          source: "claude-skills",
          message: `claude_skill_get failed for pinned skill "${s.name}"`,
          detail: { error: e instanceof Error ? e.message : String(e) },
        });
      }
    }
    if (parts.length > 0) {
      msgs.splice(insertAt, 0, {
        conversation_id: conversationId,
        role: "system",
        content: parts.join("").trimStart(),
      });
      injected = true;
    }
  }
  return { injected, pinnedLimit };
}
