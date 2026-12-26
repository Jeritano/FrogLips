import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  set: vi.fn(),
  api: {} as Record<string, unknown>,
}));
vi.mock("../../contexts/SettingsContext", () => {
  const get = async () => h.settings;
  return {
    useSettingsGetter: () => get,
    useUpdateSettings: () => h.set,
    useSettings: () => h.settings,
    useSettingsField: (sel: (s: unknown) => unknown) => sel(h.settings),
    useSettingsFieldOptional: (sel: (s: unknown) => unknown) => sel(h.settings),
  };
});
vi.mock("../../lib/tauri-api", () => ({
  api: new Proxy(
    {},
    {
      get: (_t, k: string) =>
        (h.api[k] ??= vi.fn(async () => undefined)) as unknown,
    },
  ),
  MAIN_WINDOW_ONLY: "main window only",
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

import { ApiRegistrySettings } from "../ApiRegistrySettings";
import { McpSettings } from "../McpSettings";
import { SettingsModal } from "../SettingsModal";
import { ModelScopeBrowserTab } from "../model-browser/ModelScopeBrowserTab";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let box: HTMLDivElement;
const render = (el: React.ReactElement) => act(async () => root.render(el));
const button = (label: string) =>
  Array.from(box.querySelectorAll("button")).find(
    (b) => b.textContent === label,
  ) as HTMLButtonElement;
const click = (label: string) => act(async () => button(label).click());
const change = (el: Element, value: string) =>
  act(async () => {
    const proto = Object.getPrototypeOf(el) as object;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(
      new Event(el.tagName === "SELECT" ? "change" : "input", {
        bubbles: true,
      }),
    );
  });
const q = <T extends Element>(sel: string) => box.querySelector(sel) as T;

beforeEach(() => {
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  h.settings = {};
  h.api = {};
  h.set = vi.fn(async (patch: Record<string, unknown>) => {
    h.settings = { ...h.settings, ...patch };
    return h.settings;
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

describe("saved APIs", () => {
  const form = () =>
    Array.from(box.querySelectorAll<HTMLInputElement>(".api-form input"));
  async function add() {
    await click("+ Add API");
    await change(form()[0], "GitHub");
    await change(form()[1], "https://api.github.com");
    await change(form()[4], "typed-key");
    await click("Save");
  }

  it("asks for the key again when a just-added entry moves to another host", async () => {
    h.set = vi.fn(async (patch: { saved_apis: { api_key: string }[] }) => ({
      saved_apis: patch.saved_apis.map((a) => ({
        ...a,
        api_key: "__keychain__",
      })),
    }));
    await render(<ApiRegistrySettings />);
    await add();
    await click("Edit");
    await change(form()[1], "https://other.example");
    await click("Save");
    expect(h.set).toHaveBeenCalledTimes(1);
    expect(box.textContent).toContain("different host");
  });

  it("keeps the form and leaves the list alone when the save fails", async () => {
    h.set = vi.fn(async () => {
      throw new Error("disk full");
    });
    await render(<ApiRegistrySettings />);
    await add();
    expect(form()[4].value).toBe("typed-key");
    expect(box.querySelectorAll('[data-testid="api-row"]')).toHaveLength(0);
    expect(box.textContent).toContain("disk full");
  });
});

describe("adding an MCP server", () => {
  async function fill(args: string, env: string) {
    await render(<McpSettings />);
    await click("+ Add MCP server");
    await change(q('[aria-label="MCP server name"]'), "files");
    await change(q('[aria-label="MCP server command"]'), "npx");
    await change(q('[aria-label="MCP server arguments"]'), args);
    await change(q('[aria-label="MCP server environment variables as JSON"]'), env);
  }

  it("keeps a quoted argument whole and number env values, and starts once", async () => {
    let started!: () => void;
    const start = vi.fn(
      () => new Promise<void>((r) => (started = () => r())),
    );
    h.api.mcpStartServer = start;
    await fill('-y pkg "/Users/x/My Docs"', '{"PORT": 3000}');
    await click("Add & start");
    expect(button("Add & start").disabled).toBe(true);
    await click("Add & start");
    expect(start).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(start.mock.calls[0]);
    expect(sent).toContain('"/Users/x/My Docs"');
    expect(sent).toContain('"3000"');
    await act(async () => started());
  });

  it("refuses an env value that is not text", async () => {
    await fill("", '{"A": {"b": 1}}');
    await click("Add & start");
    expect(box.textContent).toContain("env 'A' must be a text value");
    expect(h.api.mcpStartServer).toBeUndefined();
  });
});

describe("Settings controls", () => {
  const modal = () => (
    <SettingsModal
      open
      onClose={() => {}}
      status={null}
      themePref="system"
      onSetThemePref={() => {}}
      onRerunWizard={() => {}}
      onBackendsChanged={() => {}}
    />
  );
  const pane = (id: string) =>
    act(async () =>
      q<HTMLButtonElement>(`[data-testid="settings-pane-${id}"]`).click(),
    );

  it("keeps a changed value after switching panes, and shows a saved draft model", async () => {
    h.settings = { mlx_draft_model: "org/small" };
    h.api.listAllModels = vi.fn(async () => ({ mlx: [] }));
    await render(modal());
    await change(q('[data-testid="settings-keep-alive"]'), "5m");
    await change(q('[data-testid="settings-agent-max-iter"]'), "120");
    await pane("backends");
    expect(
      q<HTMLSelectElement>('[data-testid="settings-mlx-draft-model"]').value,
    ).toBe("org/small");
    await change(q('[data-testid="settings-inference-permits"]'), "3");
    await pane("general");
    expect(q<HTMLSelectElement>('[data-testid="settings-keep-alive"]').value).toBe(
      "5m",
    );
    expect(
      q<HTMLInputElement>('[data-testid="settings-agent-max-iter"]').value,
    ).toBe("120");
    await pane("backends");
    expect(
      q<HTMLInputElement>('[data-testid="settings-inference-permits"]').value,
    ).toBe("3");
  });
});

describe("ModelScope search", () => {
  const model = (name: string) => ({
    repo: `o/${name}`,
    name,
    org: "o",
    downloads: 0,
    stars: 0,
    last_updated: 0,
    task: null,
    support_api_inference: false,
    avatar: null,
    cover: null,
  });

  it("waits for typing to pause and drops an older answer", async () => {
    vi.useFakeTimers();
    const answers = new Map<string, (m: unknown[]) => void>();
    const search = vi.fn(
      (query: string) => new Promise((r) => answers.set(query, r)),
    );
    h.api.modelscopeSearch = search;
    const type = async (query: string, ms: number) => {
      await render(<ModelScopeBrowserTab query={query} />);
      await act(async () => vi.advanceTimersByTime(ms));
    };
    await type("q", 100);
    await type("qw", 400);
    await type("qwen", 400);
    expect(search.mock.calls.map((c) => c[0])).toEqual(["qw", "qwen"]);
    await act(async () => answers.get("qwen")!([model("current")]));
    await act(async () => answers.get("qw")!([model("stale")]));
    expect(box.textContent).toContain("o/current");
    expect(box.textContent).not.toContain("o/stale");
    vi.useRealTimers();
  });
});
