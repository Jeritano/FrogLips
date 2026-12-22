import { describe, expect, it } from "vitest";
import { OUTLIVES_RUN_TOOLS } from "../dispatch";
import { coveredByAdvanceApproval } from "../approvals";
import { TOOL_REGISTRY } from "../tool-registry";

/** Calls that save app state a later run or the person relies on: memories,
 *  the clipboard, Flows, workflow skills, settings and imported skills. */
const SAVES_APP_STATE =
  /\b(?:saveMemory|addMemory|updateMemoryStatus|deleteMemory|memorySetContext|workflowSave|workflowDelete|workflowSkillSave|workflowSkillDelete|agentClipboardSet|settingsSet|claudeSkillImport|claudeSkillSetEnabled|claudeSkillSetPinned|claudeSkillDelete)\(/;

describe("tools whose effect outlives the run", () => {
  it("include every tool whose handler saves app state", () => {
    const saving = TOOL_REGISTRY.filter((d) => SAVES_APP_STATE.test(String(d.handler.run)));
    expect(saving.map((d) => d.name)).toContain("create_flow");
    for (const d of saving) {
      expect(OUTLIVES_RUN_TOOLS.has(d.name), d.name).toBe(true);
    }
  });

  it("are exactly the known set", () => {
    expect([...OUTLIVES_RUN_TOOLS].sort()).toEqual([
      "clipboard_set",
      "create_flow",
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
