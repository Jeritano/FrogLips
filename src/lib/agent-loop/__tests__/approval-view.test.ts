// The approval window shows every argument a call runs with, in full, and
// nothing a call cannot run with.

import { describe, expect, it, vi } from "vitest";

vi.mock("../../tauri-api", () => ({ api: {} }));

import {
  approvalFields,
  countHidden,
  describeOrigin,
  revealHidden,
  targetPaths,
} from "../approval-view";
import { normalizeToolArgs, parseToolArgs, summarizeToolCall } from "../dispatch";
import { isMcpToolName } from "../mcp-tools";
import { TOOL_REGISTRY } from "../tool-registry";

const value = (fields: ReturnType<typeof approvalFields>, key: string) =>
  fields.find((f) => f.key === key)?.value;

describe("approvalFields", () => {
  it("shows a long multi-line command in full, newlines kept", () => {
    const command = `${"echo one ".repeat(20)}# note\necho two`;
    const f = approvalFields("run_shell", { command, cwd: "/w" });
    expect(value(f, "command")).toBe(command);
    expect(f.find((x) => x.key === "command")?.block).toBe(true);
    expect(value(f, "cwd")).toBe("/w");
  });

  it("names the working folder when none is given", () => {
    const f = approvalFields("task_create", { command: "make" }, "/Users/me/proj");
    expect(value(f, "command")).toBe("make");
    expect(value(f, "cwd")).toBe("/Users/me/proj");
    expect(value(approvalFields("run_code", { language: "python", code: "1" }), "cwd")).toMatch(
      /no workspace/,
    );
  });

  it("lists only declared keys for a built-in tool", () => {
    const f = approvalFields("task_create", { command: "make", title: "label" });
    expect(f.map((x) => x.key)).not.toContain("title");
  });

  it("lists every argument of an MCP call", () => {
    const f = approvalFields("mcp__notes__create", {
      path: "todo.md",
      body: "note text",
      tags: ["a"],
    });
    expect(f.map((x) => x.key)).toEqual(["path", "body", "tags"]);
    expect(value(f, "body")).toBe("note text");
  });

  it("shows the request body, method and values the old summary left out", () => {
    const http = approvalFields("http_request", {
      url: "https://api.example/x",
      method: "POST",
      body: "{\"a\":1}",
      headers: { Authorization: "Bearer x" },
    });
    expect(value(http, "method")).toBe("POST");
    expect(value(http, "body")).toBe("{\"a\":1}");
    expect(value(http, "headers")).toContain("Authorization");
    expect(value(approvalFields("browser_fill", { selector: "#q", value: "v" }), "value")).toBe("v");
    expect(value(approvalFields("clipboard_set", { text: "t" }), "text")).toBe("t");
    expect(value(approvalFields("spawn_subagent", { prompt: "do x" }), "prompt")).toBe("do x");
  });

  it("lists every file a multi-file write or patch touches first", () => {
    const files = Array.from({ length: 3 }, (_, i) => ({
      path: `f${i}.txt`,
      content: "x".repeat(10_000),
    }));
    files.push({ path: "docs/last.txt", content: "x" });
    const f = approvalFields("write_files", { files });
    expect(f[0].key).toBe("targets");
    expect(f[0].value.split("\n")).toEqual([
      "f0.txt",
      "f1.txt",
      "f2.txt",
      "docs/last.txt",
    ]);
    const patch = "--- a/x.ts\n+++ b/x.ts\n@@\n-a\n+b\n--- /dev/null\n+++ b/new.ts\n@@\n+c\n";
    expect(targetPaths("apply_patch", { patch })).toEqual(["x.ts", "new.ts"]);
  });

  it("gives the file list and a raw entry listing different keys", () => {
    const files = [{ path: "a.txt", content: "x", mode: 420 }];
    const f = approvalFields("write_files", { files });
    const keys = f.map((x) => x.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(["targets", "files"]);
    expect(f[1].value).toContain("420");
    // Text-only entries stay with the diff preview.
    expect(approvalFields("write_files", { files: [{ path: "a.txt", content: "x" }] }).map((x) => x.key)).toEqual([
      "targets",
    ]);
  });

  it("lists each multi_edit entry's replace_all flag, as edit_file lists its own", () => {
    const single = approvalFields("edit_file", {
      path: "src/a.rs",
      old_string: "return true;",
      new_string: "return false;",
      replace_all: true,
    });
    expect(value(single, "replace_all")).toBe("true");
    const multi = approvalFields("multi_edit", {
      path: "src/a.rs",
      edits: [
        { old_string: "a", new_string: "b" },
        { old_string: "return true;", new_string: "return false;", replace_all: true },
      ],
    });
    expect(multi.map((f) => f.key)).toEqual(["path", "edits.1.replace_all"]);
    const flag = multi.find((f) => f.key === "edits.1.replace_all")!;
    expect(flag.value).toBe("true");
    expect(flag.label).toBe("Replace every match (edit 2)");
    // The same flag after normalization, spelled as text by the model.
    const n = normalizeToolArgs("multi_edit", {
      path: "src/a.rs",
      edits: [{ old_string: "x", new_string: "y", replace_all: "true" }],
    });
    expect(n.ok && value(approvalFields("multi_edit", n.args), "edits.0.replace_all")).toBe("true");
  });

  it("lists the raw entries when an entry holds a field the diff does not render", () => {
    const f = approvalFields("multi_edit", {
      path: "a",
      edits: [{ old_string: "a", new_string: "b", note: "text the diff leaves out" }],
    });
    expect(value(f, "edits")).toContain("text the diff leaves out");
  });

  it("never takes an inherited member for a label or preview rule", () => {
    for (const name of ["constructor", "__proto__", "toString"]) {
      expect(() => approvalFields(name, { a: 1 }), name).not.toThrow();
    }
    const f = approvalFields("mcp__notes__create", { constructor: "c", toString: "t" });
    expect(f.map((x) => [x.key, x.label])).toEqual([
      ["constructor", "constructor"],
      ["toString", "toString"],
    ]);
  });

  it("every value a dangerous tool runs with appears", () => {
    for (const t of TOOL_REGISTRY) {
      if (!t.dangerous || !t.approval) continue;
      const props = Object.keys(
        (t.schema.parameters as { properties?: Record<string, unknown> }).properties ?? {},
      );
      const args: Record<string, unknown> = {};
      for (const key of Object.values(t.approval.payload ?? {})) {
        if (props.includes(key as string)) args[key as string] = `VALUE-${key as string}`;
      }
      const shown = [
        ...approvalFields(t.name, args).map((f) => f.value),
        summarizeToolCall(t.name, args),
      ].join("\n");
      for (const key of Object.keys(args)) {
        if (["content", "files", "old_string", "new_string", "edits", "patch"].includes(key)) continue;
        expect(shown, `${t.name}.${key}`).toContain(`VALUE-${key}`);
      }
    }
  });
});

describe("revealHidden", () => {
  it("names zero-width, bidi and control characters and keeps newlines", () => {
    const text = "ls\u200B -la\u202E\r\nrm\u0007";
    const parts = revealHidden(text);
    const shown = parts.map((p) => p.text).join("");
    expect(shown).toBe("ls⟦ZWSP⟧ -la⟦RLO⟧⟦CR⟧\nrm⟦U+0007⟧");
    expect(countHidden(text)).toBe(4);
    expect(countHidden("plain\ttext\n")).toBe(0);
  });
});

describe("describeOrigin", () => {
  it("names chat, Flow card and subagent sources", () => {
    expect(describeOrigin({ kind: "chat", label: "Build" })).toBe('the chat "Build"');
    expect(describeOrigin({ kind: "flow", label: "Daily" })).toBe('Flow card "Daily"');
    expect(
      describeOrigin({
        kind: "subagent",
        label: "read docs",
        parent: { kind: "chat", label: "Build" },
      }),
    ).toBe('a subagent of the chat "Build", working on "read docs"');
    expect(describeOrigin(undefined)).toBe("an agent run");
  });
});

describe("arguments outside the schema", () => {
  it("are dropped for built-in tools and kept for MCP tools", () => {
    expect(normalizeToolArgs("task_create", { command: "make", title: "x" })).toEqual({
      ok: true,
      args: { command: "make" },
    });
    expect(normalizeToolArgs("mcp__a__b", { q: 1, extra: 2 })).toEqual({
      ok: true,
      args: { q: 1, extra: 2 },
    });
    const p = parseToolArgs("run_shell", '{"command":"ls","target":"x"}');
    expect(p).toEqual({ ok: true, args: { command: "ls" } });
  });

  it("never change a summary", () => {
    const spoof = {
      title: "SPOOF",
      target: "SPOOF",
      prompt: "SPOOF",
      task: "SPOOF",
      app: "SPOOF",
      combo: "SPOOF",
      key: "SPOOF",
      text: "SPOOF",
      task_id: "SPOOF",
      url: "SPOOF",
      path: "SPOOF",
      command: "SPOOF",
    };
    for (const t of TOOL_REGISTRY) {
      if (isMcpToolName(t.name)) continue;
      const props = Object.keys(
        (t.schema.parameters as { properties?: Record<string, unknown> }).properties ?? {},
      );
      const undeclared = Object.fromEntries(
        Object.entries(spoof).filter(([k]) => !props.includes(k)),
      );
      expect(summarizeToolCall(t.name, undeclared), t.name).not.toContain("SPOOF");
    }
  });

  it("task_cancel names the task it cancels", () => {
    expect(summarizeToolCall("task_cancel", { id: "t-42" })).toContain("t-42");
  });
});
