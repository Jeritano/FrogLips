// A skill's declared tool list limits the run whatever names it holds.

import { describe, expect, it } from "vitest";
import {
  declaredSkillNames,
  declaredSkillTools,
  skillLimitsFromResult,
} from "../skill-limits";

describe("declaredSkillTools", () => {
  it("maps the usual names and keeps a limit that names object members", () => {
    expect(declaredSkillTools(["Read", "Grep", "Bash(git:*)"])).toEqual([
      "read_file",
      "search_files",
      "run_shell",
    ]);
    for (const odd of ["constructor", "Constructor", "__proto__", "\uFEFFconstructor", "CONSTRUCTOR(x)", "toString", "hasOwnProperty"]) {
      expect(declaredSkillTools(["Read", odd]), odd).toEqual([
        "read_file",
        odd.replace(/\(.*$/, "").trim(),
      ]);
      expect(declaredSkillTools(JSON.stringify(["Read", odd])), odd).not.toBeNull();
    }
  });

  it("is null only when nothing is declared, and empty when the value is unreadable", () => {
    expect(declaredSkillTools(null)).toBeNull();
    expect(declaredSkillTools(undefined)).toBeNull();
    expect(declaredSkillTools("[not json")).toEqual([]);
    expect(declaredSkillTools('{"Read":true}')).toEqual([]);
    expect(declaredSkillTools("null")).toEqual([]);
    expect(declaredSkillTools(42)).toEqual([]);
    expect(declaredSkillTools("[]")).toEqual([]);
    expect(declaredSkillNames('["Read", 5]')).toEqual(["Read"]);
  });

  it("limits a run from a load result whatever names it declares", () => {
    const content = JSON.stringify({ ok: true, allowed_tools: ["Read", "Constructor"] });
    expect(skillLimitsFromResult("load_claude_skill", content)).toEqual([
      ["read_file", "Constructor"],
    ]);
    // No declaration: no limit.
    expect(skillLimitsFromResult("load_claude_skill", JSON.stringify({ ok: true }))).toEqual([]);
  });
});
