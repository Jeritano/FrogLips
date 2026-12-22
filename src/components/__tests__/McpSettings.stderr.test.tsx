import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const stderr = vi.hoisted(() => ({ text: "" }));
vi.mock("../../lib/tauri-api", () => ({
  api: {
    mcpListServers: vi.fn(async () => []),
    mcpListTools: vi.fn(async () => []),
    mcpServerStderr: vi.fn(async () => stderr.text),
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
  const configs = [{ name: "fs", command: "node", args: ["server.js"] }];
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

async function openStderr(text: string) {
  stderr.text = text;
  await act(async () => root.render(<McpSettings />));
  const btn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Stderr")!;
  await act(async () => btn.click());
  return host.querySelector("pre")!;
}

describe("MCP server error output", () => {
  it("shows hidden characters in a server's stderr as marks", async () => {
    const rlo = String.fromCodePoint(0x202e);
    const pre = await openStderr(`warning: run ${rlo}hs.x`);
    expect([...pre.querySelectorAll('[data-testid="hidden-char"]')].map((m) => m.textContent)).toEqual([
      "⟦RLO⟧",
    ]);
    expect(pre.textContent).not.toContain(rlo);
  });

  it("shows ordinary stderr as it is", async () => {
    const pre = await openStderr("listening on stdio");
    expect(pre.textContent).toBe("listening on stdio");
    expect(pre.querySelector('[data-testid="hidden-char"]')).toBeNull();
  });
});
