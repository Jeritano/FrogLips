import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("../../lib/tauri-api", () => ({
  api: {
    mcpListServers: vi.fn(async () => []),
    mcpListTools: vi.fn(async () => []),
    mcpServerStderr: vi.fn(async () => ""),
  },
}));
vi.mock("../../lib/diagnostics", () => ({ logDiag: vi.fn() }));
const settings = vi.hoisted(() => ({
  get: async () => ({}),
  update: async () => undefined,
}));
vi.mock("../../contexts/SettingsContext", () => ({
  useSettingsGetter: () => settings.get,
  useUpdateSettings: () => settings.update,
}));
vi.mock("../../lib/mcp-servers", async (orig) => {
  const real = await (orig() as Promise<typeof import("../../lib/mcp-servers")>);
  const configs = [
    {
      name: "gh",
      command: "npx",
      args: ["server-github"],
      env: { GITHUB_TOKEN: "__keychain__", LOG_LEVEL: "__keychain__" },
      env_files: ["LOG_LEVEL"],
    },
    {
      name: "files",
      command: "npx",
      args: ["server-files"],
      env: { API_KEY: "__keychain__" },
      env_files: ["API_KEY"],
    },
    { name: "plain", command: "node", args: ["server.js"] },
  ];
  return {
    ...real,
    readCachedConfigs: () => configs,
    reconcileConfigs: () => ({ configs, migrated: false }),
  };
});

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { McpSettings } from "../McpSettings";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("MCP server rows", () => {
  it("say which variables other programs can read while the server runs", async () => {
    await act(async () => root.render(<McpSettings />));
    const notes = [...host.querySelectorAll('[role="note"]')].map((n) => n.textContent ?? "");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(
      /any program you run, approved agent commands included, can read GITHUB_TOKEN from its environment/,
    );
    expect(notes[0]).not.toMatch(/LOG_LEVEL/);
  });
});
