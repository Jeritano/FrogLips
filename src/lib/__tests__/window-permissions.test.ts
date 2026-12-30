// The quick prompt and detached conversation windows may only call the app
// commands listed for them in src-tauri/permissions/. This walks the code each
// window loads and checks that every command it can call is listed (or is one
// that stays with the main window on purpose).
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { api, MAIN_WINDOW_ONLY } from "../tauri-api";

const SRC = path.resolve(__dirname, "../..");
const PERMISSIONS = path.resolve(SRC, "../src-tauri/permissions");

/** Same list as MAIN_ONLY in src-tauri/src/window_access_tests.rs. */
const MAIN_ONLY = new Set([
  "mcp_start_server",
  "mcp_stop_server",
  "mcp_start_remote_server",
  "mcp_remove_server",
  "openrouter_set_key",
  "agent_audit_purge",
  "delete_mlx_model",
  "delete_ollama_model",
  "native_delete_gguf",
  "llmpm_install",
  "llmpm_serve",
  "llmpm_stop",
  "app_update_check",
  "app_update_install",
  // Writes to any path the save dialog returns, with no tool approval.
  "roundtable_save_file",
  "agent_write_folders_add",
  "agent_write_folders_remove",
]);

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(from), spec);
  for (const p of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function filesLoadedBy(entry: string): string[] {
  const seen = new Set<string>();
  const stack = [path.join(SRC, entry)];
  const imports =
    /(?:import|export)[^'"]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of fs.readFileSync(file, "utf8").matchAll(imports)) {
      const next = resolveImport(file, m[1] ?? m[2]);
      if (next && !next.includes("__tests__")) stack.push(next);
    }
  }
  return [...seen];
}

const INVOKE = /invoke(?:<[\s\S]*?>)?\(\s*["'`]([a-z0-9_]+)["'`]/g;

/** Commands behind each `api.<method>` in tauri-api.ts. */
function apiCommands(): Map<string, Set<string>> {
  const text = fs.readFileSync(path.join(SRC, "lib/tauri-api.ts"), "utf8");
  const body = text.slice(text.indexOf("export const api = {"));
  const chunks = new Map<string, string>();
  let current: string | null = null;
  for (const line of body.split("\n")) {
    const m = line.match(/^ {2}(?:async )?([a-zA-Z0-9_]+)\s*[:(<]/);
    if (m) current = m[1];
    if (current) chunks.set(current, (chunks.get(current) ?? "") + line + "\n");
  }
  const out = new Map<string, Set<string>>();
  for (const [name, chunk] of chunks) {
    const cmds = new Set([...chunk.matchAll(INVOKE)].map((m) => m[1]));
    if (chunk.includes("mintApproval(")) cmds.add("mint_tool_approval");
    out.set(name, cmds);
  }
  return out;
}

function commandsCalledBy(entry: string): Set<string> {
  const api = apiCommands();
  const cmds = new Set<string>();
  for (const file of filesLoadedBy(entry)) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/\bapi\s*\.\s*([a-zA-Z0-9_]+)/g)) {
      for (const c of api.get(m[1]) ?? []) cmds.add(c);
    }
    if (!file.endsWith("tauri-api.ts")) {
      for (const m of text.matchAll(INVOKE)) cmds.add(m[1]);
    }
  }
  return cmds;
}

/** `@tauri-apps/api/<module>` names imported by the code a window loads. */
function tauriModulesUsedBy(entry: string): Set<string> {
  const used = new Set<string>();
  const spec = /["']@tauri-apps\/api\/([a-zA-Z]+)["']/g;
  for (const file of filesLoadedBy(entry)) {
    for (const m of fs.readFileSync(file, "utf8").matchAll(spec)) used.add(m[1]);
  }
  return used;
}

function capability(file: string): string[] {
  const text = fs.readFileSync(path.resolve(SRC, "../src-tauri/capabilities", file), "utf8");
  return JSON.parse(text).permissions;
}

function allowed(file: string): Set<string> {
  const text = fs.readFileSync(path.join(PERMISSIONS, file), "utf8");
  const list = text.split("commands.allow = [")[1].split("]")[0];
  return new Set([...list.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]));
}

describe("window command permissions", () => {
  it("lets the quick prompt window call everything it uses, and no more", () => {
    expect(allowed("quick-prompt-window.toml")).toEqual(
      commandsCalledBy("main-quick.tsx"),
    );
  });

  it("lets detached conversation windows call everything they use", () => {
    const list = allowed("conversation-window.toml");
    const missing = [...commandsCalledBy("main-detached.tsx")].filter(
      (c) => !list.has(c) && !MAIN_ONLY.has(c),
    );
    expect(missing).toEqual([]);
    expect([...MAIN_ONLY].filter((c) => list.has(c))).toEqual([]);
  });

  it("finds the commands behind multi-line api calls", () => {
    const cmds = commandsCalledBy("main-detached.tsx");
    expect(cmds.has("send_message") || cmds.has("add_message")).toBe(true);
    expect(cmds.has("mlx_endpoint")).toBe(true);
  });
});

describe("window core permissions", () => {
  const windows = [
    ["main.tsx", "main.json"],
    ["main-quick.tsx", "quick-prompt.json"],
    ["main-detached.tsx", "conversation.json"],
  ] as const;
  /** The core permission each `@tauri-apps/api` module needs. */
  const needs: Record<string, string> = {
    app: "core:app:default",
    event: "core:event:allow-listen",
    image: "core:image:default",
    menu: "core:menu:default",
    path: "core:path:default",
    tray: "core:tray:default",
    webview: "core:webview:default",
    webviewWindow: "core:webview:default",
    window: "core:window:default",
  };

  it.each(windows)("%s gets the core permissions its code uses", (entry, file) => {
    const granted = capability(file);
    const missing = [...tauriModulesUsedBy(entry)]
      .filter((m) => m !== "core" && m !== "dpi")
      .filter((m) => !granted.includes(needs[m] ?? `unknown module ${m}`));
    expect(missing).toEqual([]);
  });

  it.each(windows)("%s may listen for app events but never send them", (_entry, file) => {
    const granted = capability(file);
    expect(granted).toContain("core:event:allow-unlisten");
    for (const p of granted) {
      expect(p).not.toBe("core:default");
      expect(p).not.toBe("core:event:default");
      expect(p).not.toMatch(/^core:event:allow-emit/);
    }
  });

  it("gives the quick prompt window nothing beyond listening", () => {
    expect(capability("quick-prompt.json")).toEqual([
      "core:event:allow-listen",
      "core:event:allow-unlisten",
      "quick-prompt-window",
    ]);
  });
});

describe("a command this window may not call", () => {
  it("fails with a plain message in release and dev builds", async () => {
    for (const reason of [
      "Command delete_mlx_model not allowed by ACL",
      'delete_mlx_model not allowed on window "conv-3", webview "conv-3"',
    ]) {
      invokeMock.mockRejectedValueOnce(reason);
      await expect(api.deleteMlxModel("org/model")).rejects.toBe(
        MAIN_WINDOW_ONLY,
      );
    }
  });

  it("keeps every other error as it was", async () => {
    invokeMock.mockRejectedValueOnce("model not found");
    await expect(api.deleteMlxModel("org/model")).rejects.toBe(
      "model not found",
    );
    invokeMock.mockResolvedValueOnce(undefined);
    await expect(api.deleteMlxModel("org/model")).resolves.toBeUndefined();
  });
});
