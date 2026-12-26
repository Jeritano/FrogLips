// apply_patch headers are read the same way here as by the native parser.

import { describe, expect, it, vi } from "vitest";

vi.mock("../../tauri-api", () => ({ api: {} }));

import fixture from "../../../../src-tauri/patch-header-fixture.json";
import {
  HEADER_JOINING_CHAR,
  headerHasUnreadableChar,
  patchLines,
  readPatchHeaders,
  UNREADABLE_HEADER_CHAR,
  UNREADABLE_HEADER_MESSAGE,
} from "../patch-headers";
import { patchPaths, toolTargets } from "../tool-targets";
import { classifyToolRisk } from "../risk";
import { revealHidden, targetPaths } from "../approval-view";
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

  it("fail a dry run the native parser would refuse", async () => {
    const out = JSON.parse(
      await dryRunExecute("apply_patch", {
        patch: twoSections("z.command\u061c"),
      }),
    );
    expect(out.ok).toBe(false);
    expect(out.message).toBe(UNREADABLE_HEADER_MESSAGE);
    expect(UNREADABLE_HEADER_MESSAGE).toBe(fixture.unreadable_message);
    expect(out.would_apply_patch).toBeUndefined();
  });

  it("refuse exactly the fixture's characters", () => {
    const ranges = fixture.unreadable_ranges as [number, number][];
    const listed = (c: number) => ranges.some(([a, b]) => a <= c && c <= b);
    const wrong: string[] = [];
    for (let c = 0; c < 0x110000; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      if (UNREADABLE_HEADER_CHAR.test(String.fromCodePoint(c)) !== listed(c)) {
        wrong.push(c.toString(16));
      }
    }
    expect(wrong).toEqual([]);
  });

  it("let joiners and selectors through only where they attach (fixture lists)", () => {
    const joining = fixture.joining_chars as number[];
    const spaces = fixture.white_space_ranges as [number, number][];
    const wrong: string[] = [];
    for (let c = 0; c < 0x110000; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const ch = String.fromCodePoint(c);
      const space = spaces.some(([a, b]) => a <= c && c <= b);
      if (/^\p{White_Space}$/u.test(ch) !== space) wrong.push(c.toString(16));
      if (HEADER_JOINING_CHAR.test(ch) !== joining.includes(c)) wrong.push(c.toString(16));
      if (joining.includes(c) && !UNREADABLE_HEADER_CHAR.test(ch)) wrong.push(c.toString(16));
    }
    expect(wrong).toEqual([]);
    for (const name of [
      "\u2764\ufe0f notes.md",
      "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645.md",
      "\u{1F469}\u200d\u{1F4BB}.md",
    ]) {
      expect(headerHasUnreadableChar(`+++ b/${name}`), name).toBe(false);
      expect(targetPaths("apply_patch", { patch: twoSections(name) })).toEqual([
        "README.md",
        name,
      ]);
      // The approval window marks the joiner or selector it lets through.
      expect(revealHidden(name).some((p) => p.hidden), name).toBe(true);
    }
    for (const name of ["\u200dx.md", "x.md\u200c", "a\u200d/x.md", "\ufe0fx.md"]) {
      expect(headerHasUnreadableChar(`+++ b/${name}`), name).toBe(true);
    }
  });

  it("refuse exactly the fixture's short names over its alphabet", () => {
    const alphabet = (fixture.attach_alphabet as number[]).map((c) =>
      String.fromCodePoint(c),
    );
    const want = fixture.attach_refused as string;
    const wrong: string[] = [];
    let k = 0;
    for (let len = 1; len <= (fixture.attach_max_len as number); len++) {
      for (let n = 0; n < alphabet.length ** len; n++, k++) {
        let name = "";
        for (let d = len - 1; d >= 0; d--) {
          name += alphabet[Math.floor(n / alphabet.length ** d) % alphabet.length];
        }
        const listed = ((parseInt(want[k >> 2], 16) >> (3 - (k & 3))) & 1) === 1;
        if (headerHasUnreadableChar(`+++ ${name}`) !== listed) {
          wrong.push(Array.from(name, (c) => c.codePointAt(0)!.toString(16)).join(" "));
        }
      }
    }
    expect(Math.ceil(k / 4)).toBe(want.length);
    expect(wrong).toEqual([]);
  });

  it("list every format and default-ignorable character", () => {
    const hidden = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
    const missed: string[] = [];
    for (let c = 0; c < 0x110000; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const ch = String.fromCodePoint(c);
      if (hidden.test(ch) && !UNREADABLE_HEADER_CHAR.test(ch)) {
        missed.push(c.toString(16));
      }
    }
    expect(missed).toEqual([]);
  });
});

describe("lines inside a hunk that look like headers", () => {
  it("are hunk body while the @@ counts say so", () => {
    const patch = "--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- note\n+++ x\n keep\n";
    expect(readPatchHeaders(patch).headers.map((h) => h.path)).toEqual(["q.sql", "q.sql"]);
  });

  it("still start the next file when the counts were written too high", () => {
    const patch =
      "--- a/a\n+++ b/a\n@@ -1,9 +1,9 @@\n-x\n+y\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-x\n+y\n";
    expect(readPatchHeaders(patch).headers.map((h) => h.path)).toEqual(["a", "a", "b", "b"]);
  });
});
