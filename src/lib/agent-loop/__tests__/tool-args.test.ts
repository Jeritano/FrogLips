// A built-in tool's arguments are brought to their declared types before the
// approval window, the heading, the risk check or the handler reads them, so
// all of them see the same values.

import { describe, expect, it, vi } from "vitest";

vi.mock("../../tauri-api", () => ({ api: {} }));

import { approvalFields } from "../approval-view";
import { buildConfirmDiff } from "../diff";
import {
  executeTool,
  normalizeToolArgs,
  parseToolArgs,
  summarizeToolCall,
} from "../dispatch";
import { classifyToolRisk } from "../risk";
import { TOOL_REGISTRY } from "../tool-registry";
import { toolTargets } from "../tool-targets";
import { argText, requestMethod } from "../tool-args";

const refused = (name: string, args: Record<string, unknown>) =>
  !normalizeToolArgs(name, args).ok;

describe("text fields that hold a list or object", () => {
  it("are refused before approval for every handler that reads text", () => {
    expect(
      refused("edit_file", { path: "a.sh", old_string: "x\n", new_string: ["y\n"] }),
    ).toBe(true);
    expect(refused("write_file", { path: "a", content: ["evil\n"] })).toBe(true);
    expect(refused("write_files", { files: [{ path: "a", content: ["evil"] }] })).toBe(true);
    expect(refused("apply_patch", { patch: { a: 1 } })).toBe(true);
    expect(refused("screenshot", { out_path: ["/p/.froglips/policy.json"] })).toBe(true);
    expect(refused("run_shell", { command: ["curl x"] })).toBe(true);
    expect(refused("http_request", { url: "https://a.example", method: ["DELETE"] })).toBe(true);
    expect(refused("call_api", { api: "a", method: ["DELETE"], path: "/" })).toBe(true);
    expect(refused("http_request", { url: "https://a.example", body: { k: 1 } })).toBe(true);
    const p = parseToolArgs("edit_file", '{"path":"a","old_string":"x","new_string":["y"]}');
    expect(p.ok).toBe(false);
  });

  it("are refused by executeTool too, so a replayed step cannot carry one", async () => {
    const out = JSON.parse(
      await executeTool("write_file", { path: "a", content: ["evil"] }),
    );
    expect(out).toMatchObject({ ok: false, kind: "bad_args" });
  });
});

describe("values the handler would turn into text", () => {
  it("are shown, summarised and checked as the handler uses them", () => {
    const p = parseToolArgs("run_shell", '{"command":12345}');
    expect(p).toEqual({ ok: true, args: { command: "12345" } });
    if (!p.ok) return;
    expect(summarizeToolCall("run_shell", p.args)).toBe("Run shell: 12345");

    const e = normalizeToolArgs("edit_file", { path: "a", old_string: "x", new_string: 7 });
    expect(e.ok && e.args.new_string).toBe("7");
    if (e.ok) expect(buildConfirmDiff("edit_file", e.args)).toContain("+7");
  });

  it("keep the heading and the handler on the same HTTP method", () => {
    const p = normalizeToolArgs("http_request", { url: "https://a.example", method: "delete" });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(summarizeToolCall("http_request", p.args)).toMatch(/^DELETE /);
    expect(requestMethod(p.args)).toBe("DELETE");
    expect(requestMethod({})).toBe("GET");
  });
});

describe("ordinary arguments", () => {
  it("pass through unchanged", () => {
    const args = {
      path: "src/a.ts",
      old_string: "a",
      new_string: "b",
      replace_all: true,
    };
    const p = normalizeToolArgs("edit_file", args);
    expect(p).toEqual({ ok: true, args });
    const w = { files: [{ path: "a", content: "1" }, { path: "b", content: "2" }] };
    expect(normalizeToolArgs("write_files", w)).toEqual({ ok: true, args: w });
  });

  it("accept numbers and booleans spelled as text, and treat null as absent", () => {
    expect(normalizeToolArgs("read_file", { path: "a", limit: "9000", offset: null })).toEqual({
      ok: true,
      args: { path: "a", limit: 9000 },
    });
    expect(normalizeToolArgs("delete_path", { path: "a", recursive: "true" })).toEqual({
      ok: true,
      args: { path: "a", recursive: true },
    });
    expect(normalizeToolArgs("edit_file", { path: "a", replace_all: " False " })).toEqual({
      ok: true,
      args: { path: "a", replace_all: false },
    });
    expect(refused("delete_path", { path: "a", recursive: "yes" })).toBe(true);
    expect(refused("kill_process", { pid: "abc" })).toBe(true);
  });

  it("leave untyped fields and MCP tools alone", () => {
    const v = { key: "k", value: { nested: [1, 2] } };
    expect(normalizeToolArgs("workflow_set", v)).toEqual({ ok: true, args: v });
    expect(normalizeToolArgs("mcp__s__t", { q: ["x"] })).toEqual({ ok: true, args: { q: ["x"] } });
  });
});

describe("defences behind the normalization", () => {
  it("a screenshot path that is not text is never a 'no target' call", async () => {
    const t = toolTargets("screenshot", { out_path: ["/p/.froglips/policy.json"] });
    expect(t.complete).toBe(false);
    expect(await classifyToolRisk("screenshot", { out_path: ["/x"] })).toBe("destructive");
    expect(toolTargets("screenshot", {})).toEqual({ writes: [], reads: [], complete: true });
  });

  it("the approval window lists a diff field the diff cannot render", () => {
    const f = approvalFields("edit_file", { path: "a", old_string: "x", new_string: ["evil"] });
    expect(f.find((x) => x.key === "new_string")?.value).toContain("evil");
    const ok = approvalFields("edit_file", { path: "a", old_string: "x", new_string: "y" });
    expect(ok.find((x) => x.key === "new_string")).toBeUndefined();
  });

  it("argText reads absent as empty", () => {
    expect(argText(undefined)).toBe("");
    expect(argText(null)).toBe("");
    expect(argText(3)).toBe("3");
  });
});

describe("every built-in argument has a type the normalization understands", () => {
  const KNOWN = new Set(["string", "number", "integer", "boolean", "array", "object"]);
  // Deliberately free-form: the stored value is whatever the card chooses.
  const UNTYPED = new Set(["workflow_set.value"]);
  const walk = (schema: unknown, where: string, out: string[]) => {
    const s = schema as { type?: unknown; properties?: Record<string, unknown>; items?: unknown };
    if (!s || typeof s.type !== "string" || !KNOWN.has(s.type)) {
      if (!UNTYPED.has(where)) out.push(where);
      return;
    }
    if (s.properties) for (const [k, v] of Object.entries(s.properties)) walk(v, `${where}.${k}`, out);
    if (s.type === "array") walk(s.items, `${where}[]`, out);
  };
  it("has no untyped field outside the known list", () => {
    const missing: string[] = [];
    for (const d of TOOL_REGISTRY) {
      const props = (d.schema.parameters as { properties?: Record<string, unknown> }).properties ?? {};
      for (const [k, v] of Object.entries(props)) walk(v, `${d.name}.${k}`, missing);
    }
    expect(missing).toEqual([]);
  });
});
