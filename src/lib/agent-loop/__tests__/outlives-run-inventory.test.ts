import { describe, expect, it } from "vitest";
import { OUTLIVES_RUN_TOOLS } from "../dispatch";
import { coveredByAdvanceApproval } from "../approvals";
import { TOOL_REGISTRY } from "../tool-registry";
import { api } from "../../tauri-api";

/** API wrappers that save app state a later run or the person relies on, with
 *  the Rust command each one calls: memories, the clipboard, Flows, workflow
 *  skills, settings, the folders commands may write to, imported skills, MCP
 *  servers, knowledge bases, chats, keys and saved records. */
const STATE_SAVING_COMMANDS: Record<string, string> = {
  addMemory: "add_memory",
  deleteMemory: "delete_memory",
  updateMemoryStatus: "update_memory_status",
  memoryPromote: "memory_promote",
  memoryDemote: "memory_demote",
  memorySetContext: "memory_set_context",
  workflowSave: "workflow_save",
  workflowDelete: "workflow_delete",
  workflowSkillSave: "workflow_skill_save",
  workflowSkillDelete: "workflow_skill_delete",
  agentClipboardSet: "agent_clipboard_set",
  settingsSet: "settings_set",
  setupCompleteSet: "setup_complete_set",
  claudeSkillImport: "claude_skill_import",
  claudeSkillSetEnabled: "claude_skill_set_enabled",
  claudeSkillSetPinned: "claude_skill_set_pinned",
  mcpStartServer: "mcp_start_server",
  mcpStartRemoteServer: "mcp_start_remote_server",
  mcpRemoveServer: "mcp_remove_server",
  mcpAcceptTools: "mcp_accept_tools",
  mcpOauthConnect: "mcp_oauth_connect",
  ragIngestFolder: "rag_ingest_folder",
  ragDeleteCorpus: "rag_delete_corpus",
  createConversation: "create_conversation",
  deleteConversation: "delete_conversation",
  renameConversation: "rename_conversation",
  setConversationPinned: "set_conversation_pinned",
  setConversationTags: "set_conversation_tags",
  updateConversationParams: "update_conversation_params",
  conversationFork: "conversation_fork",
  importData: "import_data",
  messagingSetToken: "messaging_set_token",
  openrouterSetKey: "openrouter_set_key",
  agentAuditPurge: "agent_audit_purge",
  agentWriteFoldersAdd: "agent_write_folders_add",
  agentWriteFoldersRemove: "agent_write_folders_remove",
  roundtableRunSave: "roundtable_run_save",
  roundtableRunDelete: "roundtable_run_delete",
};

/** Saves nothing, but what it opens stays open after the run, outside the
 *  sandbox. */
const OPENS_OUTSIDE = "open_result";

/** Helpers outside the API wrapper that save memories. */
const STATE_SAVING_HELPERS = ["saveMemory", "promoteMemory", "demoteMemory"];

/** A call of one of `names`, written directly (`api.name(`, `name(`) or in the
 *  form a module transform gives an imported call (`(0, mod.name)(`). */
function callOf(names: readonly string[]): RegExp {
  return new RegExp(`\\b(?:${names.join("|")})\\)?\\(`);
}

const SAVES_APP_STATE = callOf([...Object.keys(STATE_SAVING_COMMANDS), ...STATE_SAVING_HELPERS]);

describe("tools whose effect outlives the run", () => {
  it("the command table matches the API wrapper", () => {
    const wrappers = api as unknown as Record<string, unknown>;
    for (const [name, command] of Object.entries(STATE_SAVING_COMMANDS)) {
      expect(typeof wrappers[name], name).toBe("function");
      expect(String(wrappers[name]), name).toContain(`"${command}"`);
    }
  });

  it("the call scan sees imported calls as well as API calls", () => {
    expect(SAVES_APP_STATE.test("(0, __vi_import_3__.saveMemory)({ content })")).toBe(true);
    expect(SAVES_APP_STATE.test("await api.workflowSave(null, n, j)")).toBe(true);
    expect(SAVES_APP_STATE.test("api.workflowSkillList()")).toBe(false);
  });

  it("are the tools whose handler saves app state, and the one that opens things", () => {
    const saving = TOOL_REGISTRY.filter((d) => SAVES_APP_STATE.test(String(d.handler.run))).map(
      (d) => d.name,
    );
    // The scan must see every known one, so a blind spot fails here.
    expect(saving).toContain("remember");
    expect(saving).toContain("create_flow");
    expect([...saving, OPENS_OUTSIDE].sort()).toEqual([...OUTLIVES_RUN_TOOLS].sort());
  });

  it("include every tool bound to a command that saves app state", () => {
    const commands = new Set(Object.values(STATE_SAVING_COMMANDS));
    for (const d of TOOL_REGISTRY) {
      const bound = [d.rustCommand, d.approval?.rustCommand].filter(
        (c): c is string => typeof c === "string",
      );
      if (bound.some((c) => commands.has(c))) {
        expect(OUTLIVES_RUN_TOOLS.has(d.name), d.name).toBe(true);
      }
    }
  });

  it("are exactly the known set", () => {
    expect([...OUTLIVES_RUN_TOOLS].sort()).toEqual([
      "clipboard_set",
      "create_flow",
      "open_result",
      "remember",
      "workflow_delete_skill",
      "workflow_save_skill",
    ]);
  });

  it("saving a Flow is never covered by per-run trust; a routine write still is", () => {
    for (const given of [{ trustRun: true }, { trustRun: true, approveAllWrite: true }]) {
      expect(coveredByAdvanceApproval("create_flow", { name: "f", steps: [] }, "normal", given)).toBe(false);
    }
    expect(
      coveredByAdvanceApproval("write_file", { path: "src/a.ts", content: "x" }, "normal", { trustRun: true }),
    ).toBe(true);
  });
});
