import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

const mocks = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  update: vi.fn(async (p: Record<string, unknown>) => p),
  api: {
    listAllModels: vi.fn(async () => ({ mlx: [], ollama: [] })),
    mcpListServers: vi.fn(async () => []),
    mcpListTools: vi.fn(async () => []),
    mcpStartServer: vi.fn(async (..._a: unknown[]) => [] as unknown[]),
    mcpRemoveServer: vi.fn(async () => undefined),
    mcpStopServer: vi.fn(async () => undefined),
    mcpRegistrySearch: vi.fn(),
    claudeSkillPreview: vi.fn(async () => ({
      name: "s",
      description: "d",
      body_md: "b",
      source_path: "/f",
      allowed_tools: null,
      content_sha256: "h",
      existing: null,
    })),
    claudeSkillImport: vi.fn(() => new Promise(() => {})),
    roundtableRunList: vi.fn(async () => [] as unknown[]),
    roundtableRunDelete: vi.fn(async () => undefined),
    openrouterHasKey: vi.fn(async () => false),
  },
}));
vi.mock("../../lib/tauri-api", () => ({ api: mocks.api }));
vi.mock("../../lib/diagnostics", () => ({ logDiag: vi.fn() }));
vi.mock("../../contexts/SettingsContext", () => {
  const get = async () => mocks.settings;
  return {
    useSettingsGetter: () => get,
    useUpdateSettings: () => mocks.update,
  };
});
vi.mock("../../lib/roundtable/run-context", () => ({
  useRoundtableRun: () => ({
    running: false,
    turns: [],
    clear: () => {},
  }),
}));
vi.mock("../../hooks/useHardwareProfile", () => ({
  useHardwareProfile: () => ({ profile: null }),
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { AboutYouModal } from "../AboutYouModal";
import { McpView } from "../McpView";
import { RoutesSettings } from "../RoutesSettings";
import { RoundtableView } from "../RoundtableView";
import { SkillImportReview } from "../SkillImportReview";
import { ToolHistory } from "../ToolHistory";
import { InstalledModelsTab } from "../model-browser/InstalledModelsTab";
import { createConfig, loadConfigs } from "../../lib/chat-router";
import type { Message } from "../../types";

// The runtime's own `localStorage` is only partial; use an in-memory one.
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  },
  configurable: true,
});

let box: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  mocks.settings = {};
  mocks.update.mockClear();
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
});
afterEach(() => {
  act(() => root.unmount());
  box.remove();
});

async function render(el: ReactElement) {
  await act(async () => root.render(el));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}
function button(text: string | RegExp): HTMLButtonElement {
  const b = [...box.querySelectorAll("button")].find((x) => {
    const t = (x.getAttribute("aria-label") ?? x.textContent ?? "").trim();
    return typeof text === "string" ? t === text : text.test(t);
  });
  if (!b) throw new Error(`no button ${text}`);
  return b;
}
const click = (b: HTMLElement) => act(async () => b.click());
async function type(sel: string, value: string) {
  const el = box.querySelector(sel) as HTMLInputElement;
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const set = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("AboutYouModal", () => {
  it("saves the profile as off when the box is unticked", async () => {
    mocks.settings = { user_profile: { enabled: true, name: "Alex" } };
    await render(<AboutYouModal onClose={() => {}} />);
    await click(box.querySelector('input[type="checkbox"]') as HTMLElement);
    await click(button("Save"));
    expect(mocks.update.mock.calls[0][0].user_profile).toMatchObject({
      enabled: false,
    });
  });

  it("turns a newly filled profile on and holds each field to its byte limit", async () => {
    await render(<AboutYouModal onClose={() => {}} />);
    await type('input[placeholder="e.g. Alex"]', "字".repeat(100));
    await click(button("Save"));
    expect(mocks.update.mock.calls[0][0].user_profile).toMatchObject({
      enabled: true,
      name: "字".repeat(66),
    });
  });
});

describe("RoutesSettings", () => {
  const route = {
    id: "r1",
    label: "Coder",
    whenToUse: "",
    model: "",
    backend: "ollama" as const,
  };

  it("keeps a typed comma and new line in the list boxes", async () => {
    createConfig("A", [route]);
    await render(<RoutesSettings status={null} />);
    const kw = () => box.querySelector(".route-kw-input") as HTMLInputElement;
    await type(".route-kw-input", "code, ");
    expect(kw().value).toBe("code, ");
    await type(".route-kw-input", "code, debug");
    expect(loadConfigs()[0].routes[0].keywords).toEqual(["code", "debug"]);
    await type(".route-utt-input", "fix this\n");
    expect(
      (box.querySelector(".route-utt-input") as HTMLTextAreaElement).value,
    ).toBe("fix this\n");
  });

  it("offers the built-in engine's models", async () => {
    mocks.api.listAllModels.mockResolvedValueOnce({
      mlx: [{ id: "org/both", backend: "mlx" }],
      ollama: [],
      native: [{ id: "org/both", backend: "native" }],
    } as never);
    createConfig("A", [route]);
    await render(<RoutesSettings status={null} />);
    const select = box.querySelector(".route-model-select") as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual([
      "",
      "mlx::org/both",
      "native::org/both",
    ]);
    expect(select.options[2].textContent).toContain("built-in engine");
  });

  it("asks twice before deleting a configuration or a route", async () => {
    createConfig("A", [route]);
    await render(<RoutesSettings status={null} />);
    const remove = () =>
      box.querySelector('button[title="Remove route"]') as HTMLElement;
    await click(remove());
    expect(loadConfigs()[0].routes).toHaveLength(1);
    await click(remove());
    expect(loadConfigs()[0].routes).toHaveLength(0);
    const del = () => button(/Delete/);
    await click(del());
    expect(loadConfigs()).toHaveLength(1);
    await click(del());
    expect(loadConfigs()).toHaveLength(0);
  });
});

describe("McpView", () => {
  const server = (name: string) => ({
    name,
    command: "npx",
    args: ["-y", `pkg-${name}`],
    enabled: true,
  });

  it("does not bring back a server removed while another was being added", async () => {
    mocks.settings = { mcp_servers: [server("old")] };
    let connected: (v: unknown[]) => void = () => {};
    mocks.api.mcpStartServer.mockImplementationOnce(
      () => new Promise<unknown[]>((r) => (connected = r)),
    );
    await render(<McpView />);
    await click(button("+ Add manually"));
    await type('input[placeholder="name"]', "new");
    await type('input[placeholder^="command"]', "npx");
    await type('input[placeholder^="args"]', `-y srv "/tmp/My Files"`);
    await click(button("Connect"));
    expect(mocks.api.mcpStartServer.mock.calls[0][2]).toEqual([
      "-y",
      "srv",
      "/tmp/My Files",
    ]);
    await click(button("Remove"));
    await click(button("Click again to confirm"));
    await act(async () => connected([]));
    const last = mocks.update.mock.calls[mocks.update.mock.calls.length - 1][0] as {
      mcp_servers: { name: string }[];
    };
    expect(last.mcp_servers.map((s) => s.name)).toEqual(["new"]);
  });

  it("marks only the configured entry as added, not one with the same last word", async () => {
    vi.useFakeTimers();
    mocks.settings = { mcp_servers: [server("mcp")] };
    const entry = (id: string, pkg: string) => ({
      id,
      title: id,
      description: "",
      transport: "package",
      package_registry: "npm",
      package_name: pkg,
      package_args: [],
      env_required: [],
    });
    mocks.api.mcpRegistrySearch.mockResolvedValue({
      servers: [entry("x/mcp", "pkg-mcp"), entry("y/mcp", "other")],
      next: null,
    });
    await render(<McpView />);
    await click(button("Browse"));
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();
    const cards = [...box.querySelectorAll(".mcp-card")];
    expect(cards[0].textContent).toContain("Added");
    expect(cards[1].textContent).not.toContain("Added");
    await click(button("Add"));
    expect(
      (box.querySelector('input[placeholder="name"]') as HTMLInputElement).value,
    ).toBe("mcp-2");
  });
});

describe("RoundtableView", () => {
  const rows = () => box.querySelectorAll(".wf-list-item");

  it("asks twice before deleting, and a deleted table stays deleted", async () => {
    await render(<RoundtableView />);
    expect(rows()).toHaveLength(1);
    await click(button("Delete My roundtable"));
    expect(rows()).toHaveLength(1);
    await click(button("Delete My roundtable for good"));
    expect(rows()).toHaveLength(0);
    act(() => root.unmount());
    root = createRoot(box);
    await render(<RoundtableView />);
    expect(rows()).toHaveLength(0);
  });

  it("lists outcomes that belong to no table", async () => {
    mocks.api.roundtableRunList.mockResolvedValue([
      { id: 1, table_id: null, name: "Loose one", turns: 2 },
    ]);
    await render(<RoundtableView />);
    expect(box.textContent).toContain("Loose one");
    mocks.api.roundtableRunList.mockResolvedValue([]);
  });

  it("names added seats from the table and lets a number box be retyped", async () => {
    await render(<RoundtableView />);
    await click(button("+ New roundtable"));
    await type('input[aria-label="Seat name"]', "Ann");
    await click(button("+ Add participant"));
    const names = [...box.querySelectorAll('input[aria-label="Seat name"]')].map(
      (i) => (i as HTMLInputElement).value,
    );
    expect(names[names.length - 1]).toBe("Seat 3");
    const rounds = 'input[type="number"][max="30"]';
    await type(rounds, "");
    expect((box.querySelector(rounds) as HTMLInputElement).value).toBe("");
  });

  it("resets the open table after a second click, keeping it saved", async () => {
    vi.useFakeTimers();
    await render(<RoundtableView />);
    await click(button("+ New roundtable"));
    await type(".rt-topic", "Mine");
    await click(button("Reset"));
    expect(
      (box.querySelector(".rt-topic") as HTMLTextAreaElement).value,
    ).toBe("Mine");
    await click(button("Confirm reset?"));
    await type(".rt-topic", "After reset");
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    vi.useRealTimers();
    const saved = JSON.parse(localStorage.getItem("roundtable.saved")!);
    expect(saved[saved.length - 1].topic).toBe("After reset");
  });
});

describe("SkillImportReview", () => {
  it("ignores Escape while the import runs", async () => {
    const onCancel = vi.fn();
    await render(
      <SkillImportReview folder="/f" onDone={() => {}} onCancel={onCancel} />,
    );
    await click(button("Import"));
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
    });
    expect(onCancel).not.toHaveBeenCalled();
  });
});

describe("ToolHistory", () => {
  it("does not call a tool with no result ok", async () => {
    const messages = [
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "1", function: { name: "t", arguments: "{}" } }],
      },
    ] as unknown as Message[];
    await render(<ToolHistory messages={messages} onClose={() => {}} />);
    expect(box.querySelector(".tool-history-status")?.textContent).toBe(
      "no result yet",
    );
  });
});

describe("InstalledModelsTab", () => {
  it("claims no models only after a scan that worked", async () => {
    const tab = (err: string | null, scanning: boolean) => (
      <InstalledModelsTab
        installedOllama={[]}
        installedMlx={[]}
        ggufInstalled={[]}
        installedErr={err}
        ggufInstalledErr={null}
        deleting={null}
        errors={new Map()}
        confirmDelete={null}
        query=""
        requestRemove={() => {}}
        requestRemoveGguf={() => {}}
        onAbliterate={() => {}}
        onRetry={() => {}}
        scanning={scanning}
      />
    );
    await render(tab("boom", false));
    expect(box.textContent).not.toContain("No models installed");
    await render(tab(null, true));
    expect(box.textContent).not.toContain("No models installed");
    await render(tab(null, false));
    expect(box.textContent).toContain("No models installed");
  });
});
