/**
 * Curated picker — the SAFE-to-pick tool ids surfaced as checkboxes. NOT
 * every tool the runner can dispatch (see `agent-loop/tools.ts` for the
 * full list); the picker intentionally omits irreversible / destructive
 * tools (delete_path, kill_process, agent_undo) and out-of-process glue
 * (spawn_subagent, await_subagents, mcp__*) so the UI can't accidentally
 * grant a card high-blast-radius capability with a single click.
 *
 * Important: `draft.tools` may contain entries OUTSIDE this list (set via
 * direct DB edit, migrated from a future schema, etc.). The save path
 * MUST preserve those — see `toggleTool` and the picker's `ALL_TOOLS`
 * iteration in ToolPicker.tsx. Wiping unknown entries would silently downgrade a
 * card's permissions.
 */
export const ALL_TOOLS = [
  // Filesystem read
  "read_file",
  "list_dir",
  "search_files",
  "file_exists",
  // Filesystem mutate
  "edit_file",
  "multi_edit",
  "write_file",
  "make_dir",
  "move_path",
  "copy_path",
  // Diff / hash inspection
  "diff_files",
  "hash_file",
  // Shell + automation
  "run_shell",
  "run_code",
  "applescript_run",
  "open_app",
  "open_result",
  "show_notification",
  // Git
  "git_status",
  "git_diff",
  "git_log",
  "git_show",
  "git_branches",
  "git_commit",
  // Knowledge / project search
  "find_definition",
  "find_references",
  "format_code",
  "search_project_knowledge",
  "calculate",
  // Long-term semantic memory
  "recall_memory",
  "remember",
  // PDF / web
  "read_pdf",
  "web_fetch",
  "web_search",
  "http_request",
  // UI / clipboard
  "screenshot",
  "clipboard_get",
  "clipboard_set",
  // Process inspection (kill_process intentionally omitted)
  "list_processes",
  // Filesystem watch
  "watch_path",
  "poll_watch",
  "stop_watch",
  "list_watches",
  // Image gen
  // Task management
  "task_create",
  "task_status",
  "task_list",
  // Interaction
  "ask_user",
  // Procedural memory (workflow skills) — saved sequences of tool calls
  // that future runs can replay by name.
  "workflow_save_skill",
  "workflow_list_skills",
  "workflow_get_skill",
  "workflow_invoke_skill",
  "workflow_delete_skill",
  // Claude Skills (imported Anthropic SKILL.md packages) — list/load the
  // user's imported skill library. Useful in workflow agents that want
  // to mount domain knowledge on demand instead of carrying the body in
  // the card's system prompt.
  "list_claude_skills",
  "load_claude_skill",
];
