import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServerConfig } from "../../types";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  settings: {} as { mcp_servers?: unknown[] },
  save: vi.fn(),
  api: {
    mcpListServers: vi.fn(),
    mcpListTools: vi.fn(),
    mcpStartServer: vi.fn(),
    mcpStopServer: vi.fn(),
    mcpRemoveServer: vi.fn(),
    mcpServerStderr: vi.fn(),
  },
}));
vi.mock("../../lib/tauri-api", () => ({ api: h.api }));
vi.mock("../../lib/diagnostics", () => ({ logDiag: vi.fn() }));
vi.mock("../../contexts/SettingsContext", () => {
  const get = async () => h.settings;
  return {
    useSettingsGetter: () => get,
    useUpdateSettings: () => h.save,
  };
});

import { McpSettings } from "../McpSettings";

let box: HTMLDivElement;
let root: Root;
let running: unknown[];
const onConfigsChanged = vi.fn();

const files: McpServerConfig = {
  name: "files",
  command: "npx",
  args: ["-y", "pkg-files"],
  enabled: true,
};
const live = { name: "files", status: "running", tool_count: 2 };

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
async function draw() {
  await act(async () =>
    root.render(<McpSettings onConfigsChanged={onConfigsChanged} />),
  );
  await settle();
}
const button = (text: string) => {
  const found = [...box.querySelectorAll("button")].find(
    (b) => b.textContent === text,
  );
  if (!found) throw new Error(`no button ${text}`);
  return found;
};
async function click(text: string) {
  await act(async () => button(text).click());
  await settle();
}
const field = (what: string) =>
  box.querySelector<HTMLInputElement>(`[aria-label="MCP server ${what}"]`);
async function type(what: string, value: string) {
  const el = field(what)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const problem = () =>
  box.querySelector(".error-bar-text:last-of-type")?.textContent ?? null;
const saved = () => h.settings.mcp_servers as McpServerConfig[];

beforeEach(() => {
  h.settings = { mcp_servers: [files] };
  running = [];
  onConfigsChanged.mockClear();
  for (const fn of Object.values(h.api))
    fn.mockReset().mockResolvedValue(undefined);
  h.save.mockReset().mockImplementation(async (patch: object) => {
    h.settings = { ...h.settings, ...patch };
    return h.settings;
  });
  h.api.mcpListServers.mockImplementation(async () => running);
  h.api.mcpListTools.mockResolvedValue([{ name: "read" }, { name: "list" }]);
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

describe("the MCP servers in Settings", () => {
  it("shows an example when there are none", async () => {
    h.settings = {};
    await draw();
    expect(box.textContent).toContain("No MCP servers configured. Example:");
  });

  it("shows a server's command, state and tools, and starts and stops it", async () => {
    await draw();
    expect(box.textContent).toContain("stopped");
    expect(box.textContent).toContain("not running");
    expect(box.querySelector("code")!.textContent).toBe("npx -y pkg-files");
    running = [live];
    await click("Start");
    expect(h.api.mcpStartServer.mock.calls[0].slice(0, 3)).toEqual([
      "files",
      "npx",
      ["-y", "pkg-files"],
    ]);
    expect(box.textContent).toContain("2 tools");
    expect(box.textContent).toContain(
      "tools: mcp__files__read, mcp__files__list",
    );
    running = [];
    await click("Stop");
    expect(h.api.mcpStopServer).toHaveBeenCalledExactlyOnceWith("files");
    expect(button("Start")).toBeTruthy();
  });

  it("stops before it starts again on Restart", async () => {
    running = [{ ...live, last_error: "crashed" }];
    await draw();
    expect(problem()).toBe("Server error: crashed");
    await click("Restart");
    expect(h.api.mcpStopServer.mock.invocationCallOrder[0]).toBeLessThan(
      h.api.mcpStartServer.mock.invocationCallOrder[0],
    );
    await act(async () =>
      box.querySelector<HTMLElement>(".error-bar-retry")!.click(),
    );
    await settle();
    expect(h.api.mcpStartServer).toHaveBeenCalledTimes(2);
  });

  it("says why a server did not start or stop", async () => {
    h.api.mcpStartServer.mockRejectedValue("not found");
    await draw();
    await click("Start");
    expect(problem()).toBe("Start 'files': not found");
    running = [live];
    h.api.mcpStopServer.mockRejectedValue("stuck");
    await click("Restart");
    // The start that follows is what the user is told about.
    expect(problem()).toBe("Start 'files': not found");
  });

  it("removes a server on the second click, and keeps it when that fails", async () => {
    await draw();
    await click("Remove");
    expect(h.save).not.toHaveBeenCalled();
    h.save.mockRejectedValueOnce("disk full");
    await click("Click again to confirm");
    expect(problem()).toBe("Couldn't remove 'files': disk full");
    expect(onConfigsChanged).not.toHaveBeenCalled();
    await click("Remove");
    await click("Click again to confirm");
    expect(saved()).toEqual([]);
    expect(h.api.mcpRemoveServer).toHaveBeenCalledExactlyOnceWith("files");
    expect(onConfigsChanged).toHaveBeenCalledOnce();
    expect(box.querySelector("code")!.textContent).toContain("npx -y @model");
  });

  it("opens and closes what the server wrote to stderr", async () => {
    h.api.mcpServerStderr.mockResolvedValueOnce("  ");
    await draw();
    await click("Stderr");
    expect(box.querySelector("pre")!.textContent).toBe("(no stderr captured)");
    await click("Stderr");
    expect(box.querySelector("pre")).toBeNull();
    h.api.mcpServerStderr.mockRejectedValueOnce("gone");
    await click("Stderr");
    expect(box.querySelector("pre")!.textContent).toBe("gone");
  });

  it("asks for the state again every 4 s while the window is seen", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const visible = vi.spyOn(document, "visibilityState", "get");
    const asked = () => h.api.mcpListServers.mock.calls.length;
    await draw();
    expect(asked()).toBe(1);
    await act(async () => void vi.advanceTimersByTime(4000));
    expect(asked()).toBe(2);
    visible.mockReturnValue("hidden");
    await act(async () => void vi.advanceTimersByTime(8000));
    expect(asked()).toBe(2);
    visible.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(asked()).toBe(3);
    visible.mockRestore();
    vi.useRealTimers();
  });
});

describe("adding a server in Settings", () => {
  it("saves it once it runs, and clears the form", async () => {
    await draw();
    await click("+ Add MCP server");
    await type("name", "My git!");
    await type("command", "uvx");
    await type("arguments", "srv --all");
    await type("environment variables as JSON", '{"A":"1","B":2}');
    await type("variables given as files", "A");
    await click("Add & start");
    expect(saved()[1]).toEqual({
      name: "My-git",
      command: "uvx",
      args: ["srv", "--all"],
      env: { A: "1", B: "2" },
      env_files: ["A"],
      enabled: true,
    });
    expect(onConfigsChanged).toHaveBeenCalledOnce();
    expect(field("name")).toBeNull();
    await click("+ Add MCP server");
    expect(field("name")!.value).toBe("");
    expect(field("variables given as files")!.value).toBe("");
  });

  it("says what is wrong and keeps what was typed, on Cancel too", async () => {
    await draw();
    await click("+ Add MCP server");
    await type("name", "files");
    await click("Add & start");
    expect(problem()).toBe("Name and command are required.");
    await type("command", "npx");
    await click("Add & start");
    expect(problem()).toBe("A server named 'files' already exists.");
    await type("name", "git");
    await type("environment variables as JSON", "[1]");
    await click("Add & start");
    expect(problem()).toBe('env must be a JSON object, e.g. {"FOO":"bar"}');
    await type("environment variables as JSON", "{nope");
    await click("Add & start");
    expect(problem()).toMatch(/^env must be valid JSON: /);
    await type("environment variables as JSON", "");
    h.api.mcpStartServer.mockRejectedValue("not found");
    await click("Add & start");
    expect(problem()).toBe("Start 'git': not found");
    expect(button("Add & start").disabled).toBe(false);
    expect(saved()).toEqual([files]);

    await click("Cancel");
    expect(problem()).toBeNull();
    await click("+ Add MCP server");
    expect(field("name")!.value).toBe("git");
    expect(field("command")!.value).toBe("npx");
  });

  it("takes the server back when it cannot be saved", async () => {
    await draw();
    await click("+ Add MCP server");
    await type("name", "git");
    await type("command", "npx");
    h.save.mockRejectedValueOnce("disk full");
    await click("Add & start");
    expect(problem()).toBe(
      "Couldn't save 'git', so it was not added: disk full",
    );
    expect(h.api.mcpRemoveServer).toHaveBeenCalledExactlyOnceWith("git");
    expect(field("name")!.value).toBe("git");
    expect(onConfigsChanged).not.toHaveBeenCalled();
  });

  it("does not remove a server while another one is starting", async () => {
    let started!: () => void;
    h.api.mcpStartServer.mockImplementation(
      () => new Promise<void>((r) => (started = r)),
    );
    await draw();
    await click("+ Add MCP server");
    await type("name", "git");
    await type("command", "npx");
    await click("Add & start");
    expect(button("Remove").disabled).toBe(true);
    await act(async () => started());
    await settle();
    expect(saved().map((c) => c.name)).toEqual(["files", "git"]);
    expect(button("Remove").disabled).toBe(false);
  });
});
