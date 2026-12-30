/** The Skills & Tools page: skills, built-in tools and MCP servers. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  AppSettings,
  ClaudeSkillSummary,
  McpServerInfo,
} from "../../types";

const m = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  changed: new Set<() => void>(),
  announce: vi.fn(),
  api: {
    claudeSkillList: vi.fn(),
    claudeSkillSetEnabled: vi.fn(async () => {}),
    claudeSkillSetPinned: vi.fn(async () => {}),
    claudeSkillGet: vi.fn(),
    mcpListServers: vi.fn(),
    mcpStartServer: vi.fn(async () => []),
    mcpStopServer: vi.fn(async () => {}),
    mcpReviewTools: vi.fn(),
    mcpAcceptTools: vi.fn(async () => {}),
  },
  pickFolder: vi.fn(),
}));
vi.mock("../../lib/tauri-api", () => ({ api: m.api }));
vi.mock("../../lib/announce", () => ({ announce: m.announce }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: m.pickFolder }));
vi.mock("../../contexts/SettingsContext", async () => {
  const { useSyncExternalStore } = await import("react");
  const get = async () => m.settings;
  const update = async (patch: Record<string, unknown>) => {
    m.settings = { ...m.settings, ...patch };
    m.changed.forEach((f) => f());
    return m.settings;
  };
  return {
    useSettingsField: (pick: (s: unknown) => unknown) =>
      pick(
        useSyncExternalStore(
          (f) => {
            m.changed.add(f);
            return () => m.changed.delete(f);
          },
          () => m.settings,
        ),
      ),
    useSettingsGetter: () => get,
    useUpdateSettings: () => update,
  };
});
vi.mock("../McpView", () => ({ McpView: () => <p>server browser</p> }));
vi.mock("../SkillImportReview", () => ({
  SkillImportReview: (p: {
    folder: string;
    onDone: (row: { name: string }) => void;
    onCancel: () => void;
  }) => (
    <div data-testid="import-review">
      {p.folder}
      <button onClick={() => p.onDone({ name: "fresh" })}>Done</button>
      <button onClick={p.onCancel}>Cancel import</button>
    </div>
  ),
}));

import { SkillsToolsView } from "../SkillsToolsView";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const skill = (
  id: number,
  name: string,
  over: Partial<ClaudeSkillSummary> = {},
) =>
  ({
    id,
    name,
    description: `about ${name}`,
    source_path: `/sk/${name}`,
    enabled: true,
    pinned: false,
    category: "General",
    ...over,
  }) as ClaudeSkillSummary;
const live = (name: string, over: Partial<McpServerInfo> = {}) => ({
  name,
  command: "npx",
  args: [],
  status: "running",
  tool_count: 2,
  tools_state: "accepted",
  ...over,
});

let root: Root;
let box: HTMLElement;
const byId = (id: string) =>
  document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (text: string) =>
  [...box.querySelectorAll("button")].find((b) =>
    b.textContent?.trim().startsWith(text),
  )!;
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const rows = (kind: string) =>
  [...box.querySelectorAll(`[data-testid^="st-${kind}-row-"]`)].map((r) =>
    r.getAttribute("data-testid")!.replace(`st-${kind}-row-`, ""),
  );
const alert = () => box.querySelector(".st-err")?.textContent;
async function search(text: string) {
  const el = byId("st-search") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function show() {
  await act(async () => root.render(<SkillsToolsView />));
}
async function showTools() {
  await show();
  await click(byId("st-tab-toolsets")!);
}

beforeEach(() => {
  vi.clearAllMocks();
  m.settings = {} as AppSettings as Record<string, unknown>;
  m.api.claudeSkillList.mockResolvedValue([
    skill(1, "zeta"),
    skill(2, "alpha"),
    skill(3, "pinned", { pinned: true }),
    skill(4, "draw", { category: "Art", enabled: false }),
  ]);
  m.api.mcpListServers.mockResolvedValue([]);
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.useRealTimers();
});

describe("Skills", () => {
  it("lists them by category, pinned ones first", async () => {
    await show();
    expect(rows("skill")).toEqual(["draw", "pinned", "alpha", "zeta"]);
    expect(
      [...box.querySelectorAll(".st-chip")].map((c) => c.textContent),
    ).toEqual(["All 4", "Art 1", "General 3"]);
    await click(button("Art"));
    expect(rows("skill")).toEqual(["draw"]);
  });

  it("finds them by name, and starts over on the other tab", async () => {
    await show();
    await search("ALPHA");
    expect(rows("skill")).toEqual(["alpha"]);
    await search("nothing like it");
    expect(box.textContent).toContain("No skills match your search.");
    await click(byId("st-tab-toolsets")!);
    expect((byId("st-search") as HTMLInputElement).value).toBe("");
  });

  it("puts a switch back when the change could not be saved", async () => {
    await show();
    m.api.claudeSkillSetEnabled.mockRejectedValueOnce("locked");
    await click(byId("st-skill-toggle-alpha")!);
    expect(byId("st-skill-toggle-alpha")!.getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(alert()).toContain("Toggle failed: locked");
    await click(box.querySelector('[aria-label="Dismiss error"]')!);
    expect(alert()).toBeUndefined();
  });

  it("pins a skill and reads the list again", async () => {
    await show();
    await click(box.querySelector('[aria-label="Pin zeta"]')!);
    expect(m.api.claudeSkillSetPinned).toHaveBeenCalledWith("zeta", true);
    expect(m.api.claudeSkillList).toHaveBeenCalledTimes(2);
  });

  it("shows the text of a skill, or says it is gone", async () => {
    await show();
    m.api.claudeSkillGet.mockResolvedValueOnce({
      ...skill(2, "alpha"),
      body_md: "# Do it",
    });
    await click(byId("st-skill-view-alpha")!);
    expect(byId("st-skill-body-viewer")!.textContent).toContain("# Do it");
    expect(byId("st-skill-body-viewer")!.textContent).toContain("/sk/alpha");
    await click(box.querySelector('[aria-label="Close body viewer"]')!);
    expect(byId("st-skill-body-viewer")).toBeNull();
    m.api.claudeSkillGet.mockResolvedValueOnce(null);
    await click(byId("st-skill-view-alpha")!);
    expect(alert()).toContain('Skill "alpha" no longer exists.');
  });

  it("imports a chosen folder after a review", async () => {
    await show();
    m.pickFolder.mockResolvedValueOnce(null);
    await click(byId("st-skills-import")!);
    expect(byId("import-review")).toBeNull();
    m.pickFolder.mockResolvedValueOnce("/dl/fresh");
    await click(byId("st-skills-import")!);
    expect(byId("import-review")!.textContent).toContain("/dl/fresh");
    expect((byId("st-skills-import") as HTMLButtonElement).disabled).toBe(true);
    await click(button("Done"));
    expect(byId("import-review")).toBeNull();
    expect(m.announce).toHaveBeenCalledWith("Imported skill fresh");
    expect(m.api.claudeSkillList).toHaveBeenCalledTimes(2);
  });

  it("says so when there are none, or the list cannot be read", async () => {
    m.api.claudeSkillList.mockRejectedValueOnce("no db");
    await show();
    expect(box.textContent).toContain("No skills imported");
    expect(alert()).toContain("Load failed: no db");
  });
});

describe("Built-in tools", () => {
  const on = (name: string) =>
    byId(`st-tool-toggle-${name}`)!.getAttribute("aria-checked");

  it("one tool, or a whole category, goes off and on", async () => {
    m.settings = { disabled_tools: ["run_shell"] };
    await showTools();
    expect(on("run_shell")).toBe("false");
    await click(byId("st-tool-toggle-read_file")!);
    expect(m.settings.disabled_tools).toEqual(["run_shell", "read_file"]);
    expect(on("read_file")).toBe("false");

    const all = byId("st-tool-row-read_file")!
      .closest("section")!
      .querySelector<HTMLElement>(".st-section-toggle-all")!;
    expect(all.textContent).toBe("Enable all");
    await click(all);
    expect(on("read_file")).toBe("true");
    expect(m.settings.disabled_tools).not.toContain("read_file");
    expect(all.textContent).toBe("Disable all");
    await click(all);
    expect(on("read_file")).toBe("false");
  });

  it("search and the category chips narrow the list", async () => {
    await showTools();
    await search("run_shell");
    expect(rows("tool")).toContain("run_shell");
    expect(rows("tool")).not.toContain("read_file");
    await search("");
    await click(button("MCP"));
    expect(rows("tool")).toEqual([]);
    expect(box.textContent).toContain("No MCP servers configured yet.");
  });
});

describe("MCP servers", () => {
  const FILES = { name: "files", command: "npx", args: ["-y", "files"] };
  const NOTES = { name: "notes", command: "node", enabled: false };

  beforeEach(() => {
    m.settings = { mcp_servers: [FILES, NOTES] };
  });

  it("shows each server, what it runs and how it is doing", async () => {
    m.api.mcpListServers.mockResolvedValue([
      live("files"),
      live("notes", { status: "failed", last_error: "exit 1" }),
    ]);
    await showTools();
    const files = byId("st-mcp-row-files")!;
    expect(files.textContent).toContain("running");
    expect(files.textContent).toContain("2 tools");
    expect(files.textContent).toContain("npx -y files");
    const notes = byId("st-mcp-row-notes")!;
    expect(notes.textContent).toContain("failed");
    expect(notes.textContent).toContain("node — exit 1");
    expect(
      byId("st-mcp-toggle-notes")!.getAttribute("aria-checked"),
    ).toBe("false");
    await search("node");
    expect(rows("mcp")).toEqual(["notes"]);
  });

  it("starts and stops one, and says why a start failed", async () => {
    await showTools();
    m.api.mcpStartServer.mockRejectedValueOnce(new Error("not found"));
    const act1 = () =>
      [...byId("st-mcp-row-files")!.querySelectorAll("button")].find((b) =>
        /^(Start|Stop)/.test(b.textContent!),
      )!;
    await click(act1());
    expect(alert()).toContain("Start 'files': not found");
    m.api.mcpListServers.mockResolvedValue([live("files")]);
    await click(act1());
    expect(m.api.mcpStartServer).toHaveBeenLastCalledWith(
      "files",
      "npx",
      ["-y", "files"],
      undefined,
      undefined,
    );
    expect(alert()).toBeUndefined();
    expect(act1().textContent).toBe("Stop");
    m.api.mcpListServers.mockResolvedValue([]);
    await click(act1());
    expect(m.api.mcpStopServer).toHaveBeenCalledWith("files");
    expect(act1().textContent).toBe("Start");
  });

  it("quick switches build on each other", async () => {
    await showTools();
    await act(async () => {
      byId("st-mcp-toggle-files")!.click();
      byId("st-mcp-toggle-notes")!.click();
      byId("st-mcp-toggle-files")!.click();
    });
    expect(
      (m.settings.mcp_servers as { name: string; enabled?: boolean }[]).map(
        (c) => [c.name, c.enabled],
      ),
    ).toEqual([
      ["files", true],
      ["notes", true],
    ]);
    expect(m.api.mcpStopServer).toHaveBeenCalledTimes(1);
  });

  it("a changed tool list stays off until it is accepted", async () => {
    m.api.mcpListServers.mockResolvedValue([
      live("files", { tools_state: "changed" }),
    ]);
    m.api.mcpReviewTools.mockResolvedValue({
      state: "changed",
      hash: "h1",
      tools: [{ name: "read", description: "Reads", inputSchema: {} }],
    });
    await showTools();
    expect(byId("st-mcp-changed-files")).not.toBeNull();
    expect(byId("st-mcp-row-files")!.textContent).toContain(
      "its tools are off until you review the new list",
    );
    const open = byId("st-mcp-review-btn-files")!;
    expect(open.textContent).toBe("Review tools");
    await click(open);
    expect(byId("st-mcp-review-files")).not.toBeNull();
    expect(open.getAttribute("aria-expanded")).toBe("true");

    m.api.mcpAcceptTools.mockRejectedValueOnce("it changed again");
    await click(button("Accept"));
    expect(alert()).toContain(
      "Couldn't accept the tools of 'files': it changed again",
    );
    expect(m.api.mcpReviewTools).toHaveBeenCalledTimes(2);

    m.api.mcpListServers.mockResolvedValue([live("files")]);
    await click(button("Accept"));
    expect(m.api.mcpAcceptTools).toHaveBeenLastCalledWith("files", "h1");
    expect(byId("st-mcp-review-files")).toBeNull();
    expect(byId("st-mcp-changed-files")).toBeNull();
  });

  it("asks for their state every 4 seconds while the page is seen", async () => {
    vi.useFakeTimers();
    await showTools();
    const calls = () => m.api.mcpListServers.mock.calls.length;
    const start = calls();
    await act(async () => vi.advanceTimersByTimeAsync(8000));
    expect(calls()).toBe(start + 2);
    const hidden = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    await act(async () => vi.advanceTimersByTimeAsync(8000));
    expect(calls()).toBe(start + 2);
    hidden.mockRestore();
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(calls()).toBe(start + 3);
  });

  it("lists a server that was added in the server window", async () => {
    await showTools();
    await click(byId("st-mcp-browse")!);
    expect(byId("st-mcp-browse-overlay")!.textContent).toContain(
      "server browser",
    );
    m.settings = {
      mcp_servers: [FILES, NOTES, { name: "new", command: "x" }],
    };
    await click(box.querySelector('[aria-label="Close server browser"]')!);
    expect(byId("st-mcp-browse-overlay")).toBeNull();
    expect(rows("mcp")).toEqual(["files", "notes", "new"]);
  });
});
