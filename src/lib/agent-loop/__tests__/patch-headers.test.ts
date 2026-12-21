// apply_patch headers are read the same way here as by the native parser.

import { describe, expect, it, vi } from "vitest";

vi.mock("../../tauri-api", () => ({ api: {} }));

import fixture from "../../../../src-tauri/patch-header-fixture.json";
import { patchLines, readPatchHeaders } from "../patch-headers";
import { patchPaths, toolTargets } from "../tool-targets";
import { classifyToolRisk } from "../risk";
import { targetPaths } from "../approval-view";
import { dryRunExecute } from "../dry-run";

type Case = {
  name: string;
  patch: string;
  headers?: [string, string][];
  unreadable?: boolean;
};

const twoSections = (second: string) =>
  [
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "--- /dev/null",
    `+++ b/${second}`,
    "@@ -0,0 +1 @@",
    "+x",
    "",
  ].join("\n");

describe("patch headers", () => {
  it("agree with the native parser (shared fixture)", () => {
    for (const c of fixture.cases as Case[]) {
      const read = readPatchHeaders(c.patch);
      if (c.unreadable) {
        expect(read.unreadable, c.name).toBe(true);
        continue;
      }
      expect(read.unreadable, c.name).toBe(false);
      expect(
        read.headers.map((h) => [h.side, h.path]),
        c.name,
      ).toEqual(c.headers);
    }
  });

  it("split lines as Rust str::lines does for ordinary text", () => {
    expect(patchLines("")).toEqual([]);
    expect(patchLines("\n")).toEqual([""]);
    expect(patchLines("a\r\nb\r\n")).toEqual(["a", "b"]);
    expect(patchLines("a\n\nb\n\n")).toEqual(["a", "", "b", ""]);
  });

  it("make a hidden-separator header ask, and list nothing it cannot read", async () => {
    for (const sep of ["\u2028", "\u2029", "\r\tjunk", "\u0085", "\u000b"]) {
      const patch = twoSections(`Open me.terminal${sep}`);
      expect(toolTargets("apply_patch", { patch }).complete, sep).toBe(false);
      expect(await classifyToolRisk("apply_patch", { patch }), sep).toBe(
        "destructive",
      );
      expect(targetPaths("apply_patch", { patch })).toEqual(["README.md"]);
    }
  });

  it("still classify an ordinary multi-file patch from its files", async () => {
    const patch = twoSections("notes/new.md");
    expect(toolTargets("apply_patch", { patch })).toEqual({
      writes: ["README.md", "notes/new.md"],
      reads: [],
      complete: true,
    });
    expect(await classifyToolRisk("apply_patch", { patch })).toBe("normal");
    expect(
      await classifyToolRisk("apply_patch", {
        patch: twoSections("Open me.terminal"),
      }),
    ).toBe("destructive");
    expect(patchPaths(patch)).toEqual(["README.md", "notes/new.md"]);
    expect(targetPaths("apply_patch", { patch })).toEqual([
      "README.md",
      "notes/new.md",
    ]);
  });

  it("list the same files in a dry run", async () => {
    const out = JSON.parse(
      await dryRunExecute("apply_patch", { patch: twoSections("b.md") }),
    );
    expect(out.would_apply_patch.files).toEqual(["README.md", "b.md"]);
  });
});
