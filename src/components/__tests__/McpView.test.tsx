import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  McpRegistryEntry,
  McpServerConfig,
  McpServerInfo,
} from "../../types";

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
    mcpStartRemoteServer: vi.fn(),
    mcpOauthConnect: vi.fn(),
    mcpStopServer: vi.fn(),
    mcpRemoveServer: vi.fn(),
    mcpRemoteTokenStatus: vi.fn(),
    mcpRegistrySearch: vi.fn(),
    openExternal: vi.fn(),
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
vi.mock("../ClaudeSkillsPanel", () => ({
  ClaudeSkillsPanel: ({ open }: { open: boolean }) =>
    open ? <div data-testid="skills-open" /> : null,
}));

// The runtime's own `localStorage` is only partial; use an in-memory one.
const stored = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
    clear: () => stored.clear(),
  },
});

import { McpView } from "../McpView";

let box: HTMLDivElement;
let root: Root;
let running: McpServerInfo[];

const local = (
  name: string,
  over: Partial<McpServerConfig> = {},
): McpServerConfig => ({
  name,
  command: "npx",
  args: ["-y", `pkg-${name}`],
  enabled: true,
  ...over,
});
const live = (name: string, over: Partial<McpServerInfo> = {}) =>
  ({
    name,
    command: "npx",
    args: [],
    status: "running",
    tool_count: 1,
    ...over,
  }) as McpServerInfo;
const saved = () => h.settings.mcp_servers as McpServerConfig[];

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
async function draw() {
  await act(async () => root.render(<McpView />));
  await settle();
}
const label = (b: Element) =>
  (b.getAttribute("aria-label") ?? b.textContent ?? "").trim();
function button(text: string | RegExp, within: ParentNode = box) {
  const found = [...within.querySelectorAll("button")].find((b) =>
    typeof text === "string" ? label(b) === text : text.test(label(b)),
  );
  if (!found) throw new Error(`no button ${text}`);
  return found;
}
async function click(target: string | RegExp | HTMLElement) {
  const el = target instanceof HTMLElement ? target : button(target);
  await act(async () => el.click());
  await settle();
}
const field = (start: string) =>
  [...box.querySelectorAll("input")].find((i) =>
    i.placeholder.startsWith(start),
  );
async function type(start: string, value: string) {
  const el = field(start)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const row = (name: string) =>
  [...box.querySelectorAll<HTMLElement>(".mcp-item")].find(
    (r) => r.querySelector(".mcp-item-name")!.textContent === name,
  )!;
const rows = () =>
  [...box.querySelectorAll(".mcp-item-name")].map((n) => n.textContent);
const problem = () => box.querySelector(".mcp-err")?.textContent ?? null;
const note = () => box.querySelector(".mcp-note")?.textContent ?? null;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  stored.clear();
  h.settings = {};
  running = [];
  for (const fn of Object.values(h.api))
    fn.mockReset().mockResolvedValue(undefined);
  h.save.mockReset().mockImplementation(async (patch: object) => {
    h.settings = { ...h.settings, ...patch };
    return h.settings;
  });
  h.api.mcpListServers.mockImplementation(async () => running);
  h.api.mcpListTools.mockImplementation(async (name: string) => [
    { name: `${name}_tool` },
  ]);
  h.api.mcpRemoteTokenStatus.mockResolvedValue({ state: "none" });
  h.api.mcpRegistrySearch.mockResolvedValue({ servers: [], next: null });
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.useRealTimers();
});

describe("installed MCP servers", () => {
  it("shows each server with its state, address and tools", async () => {
    h.settings = {
      mcp_servers: [
        local("files", { env: { API_KEY: "__keychain__" } }),
        { name: "web", command: "", url: "https://x.example/mcp" },
      ],
    };
    running = [
      live("files"),
      live("web", { status: "error", last_error: "no answer" }),
    ];
    h.api.mcpListTools.mockResolvedValue(
      Array.from({ length: 14 }, (_, i) => ({ name: `t${i}` })),
    );
    await draw();
    expect(button("Installed (2)")).toBeTruthy();
    expect(row("files").querySelector(".mcp-dot.running")).not.toBeNull();
    expect(row("files").textContent).toContain("stdio14 tools");
    expect(row("files").querySelector(".mcp-item-sub")!.textContent).toBe(
      "npx -y pkg-files",
    );
    expect(row("files").querySelector('[role="note"]')!.textContent).toContain(
      "can read API_KEY",
    );
    const chips = [...row("files").querySelectorAll(".mcp-toolchip")];
    expect(chips).toHaveLength(13);
    expect(chips[12].textContent).toBe("+2");

    expect(row("web").querySelector(".mcp-dot.error")).not.toBeNull();
    expect(row("web").textContent).toContain("remote");
    expect(row("web").querySelector(".mcp-item-sub")!.textContent).toBe(
      "https://x.example/mcp",
    );
    expect(row("web").querySelector(".mcp-item-err")!.textContent).toBe(
      "no answer",
    );
    expect(row("web").querySelector(".mcp-toolchip")).toBeNull();
  });

  it("sends a user without servers to the registry", async () => {
    await draw();
    expect(box.textContent).toContain("No MCP servers yet");
    await click("Browse the registry →");
    expect(field("Search MCP servers")).toBeTruthy();
  });

  it("takes over the servers an older version kept, switched off", async () => {
    stored.set("mcp.servers", JSON.stringify([local("old")]));
    await draw();
    expect(rows()).toEqual(["old"]);
    expect(saved()).toMatchObject([{ name: "old", enabled: false }]);
  });

  it("starts a server, busy until it runs", async () => {
    h.settings = { mcp_servers: [local("files"), local("other")] };
    let started!: () => void;
    h.api.mcpStartServer.mockImplementation(
      () => new Promise<void>((r) => (started = r)),
    );
    await draw();
    await click(button("Start", row("files")));
    const starting = row("files").querySelector<HTMLButtonElement>(
      '[aria-busy="true"]',
    )!;
    expect(starting.disabled).toBe(true);
    expect(button("Remove", row("files")).disabled).toBe(true);
    expect(button("Start", row("other")).disabled).toBe(false);
    running = [live("files")];
    await act(async () => started());
    await settle();
    expect(button("Stop", row("files")).disabled).toBe(false);
    expect(row("files").textContent).toContain("files_tool");

    running = [];
    await click(button("Stop", row("files")));
    expect(h.api.mcpStopServer).toHaveBeenCalledExactlyOnceWith("files");
    expect(button("Start", row("files"))).toBeTruthy();
  });

  it("says which server did not start, until the message is closed", async () => {
    h.settings = { mcp_servers: [local("files")] };
    h.api.mcpStartServer.mockRejectedValue("not found");
    await draw();
    await click("Start");
    expect(problem()).toBe("Start 'files': not found");
    expect(button("Start").disabled).toBe(false);
    await click("dismiss");
    expect(problem()).toBeNull();
  });

  it("removes a server on the second click, and keeps it when that fails", async () => {
    h.settings = { mcp_servers: [local("files"), local("other")] };
    await draw();
    await click(button("Remove", row("files")));
    expect(h.save).not.toHaveBeenCalled();
    h.save.mockRejectedValueOnce("disk full");
    await click("Click again to confirm");
    expect(problem()).toBe("Couldn't remove 'files': disk full");
    expect(rows()).toEqual(["files", "other"]);
    expect(h.api.mcpRemoveServer).not.toHaveBeenCalled();

    await click(button("Remove", row("files")));
    await click("Click again to confirm");
    expect(rows()).toEqual(["other"]);
    expect(saved().map((c) => c.name)).toEqual(["other"]);
    expect(h.api.mcpRemoveServer).toHaveBeenCalledExactlyOnceWith("files");
  });

  it("asks for the state every 4 s, one question at a time, only while seen", async () => {
    const visible = vi.spyOn(document, "visibilityState", "get");
    const asked = () => h.api.mcpListServers.mock.calls.length;
    await draw();
    expect(asked()).toBe(1);
    await wait(4000);
    expect(asked()).toBe(2);

    visible.mockReturnValue("hidden");
    await wait(8000);
    expect(asked()).toBe(2);
    visible.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(asked()).toBe(3);

    h.api.mcpListServers.mockImplementation(() => new Promise(() => {}));
    await wait(12000);
    expect(asked()).toBe(4);
    visible.mockRestore();
  });

  it("opens the skills library", async () => {
    await draw();
    await click("Skills");
    expect(box.querySelector('[data-testid="skills-open"]')).not.toBeNull();
  });
});

describe("adding a server by hand", () => {
  it("connects and then saves a local server", async () => {
    await draw();
    await click("+ Add manually");
    await type("name", "My files!");
    await type("command", " npx ");
    await type("args", '-y pkg "/tmp/My Files"');
    await type("env JSON", '{"API_KEY":"k"}');
    await type("give as files", "API_KEY");
    let connected!: () => void;
    h.api.mcpStartServer.mockImplementation(
      () => new Promise<void>((r) => (connected = r)),
    );
    await click("Connect");
    expect(h.api.mcpStartServer).toHaveBeenCalledExactlyOnceWith(
      "My-files",
      "npx",
      ["-y", "pkg", "/tmp/My Files"],
      { API_KEY: "k" },
      ["API_KEY"],
    );
    expect(button("Connecting…").disabled).toBe(true);
    expect(h.save).not.toHaveBeenCalled();
    await act(async () => connected());
    await settle();
    expect(saved()).toEqual([
      {
        name: "My-files",
        command: "npx",
        args: ["-y", "pkg", "/tmp/My Files"],
        env: { API_KEY: "k" },
        env_files: ["API_KEY"],
        enabled: true,
      },
    ]);
    expect(rows()).toEqual(["My-files"]);
    expect(field("name")).toBeUndefined();
  });

  it("keeps what was typed when it cannot be used", async () => {
    h.settings = { mcp_servers: [local("files")] };
    await draw();
    await click("+ Add manually");
    await type("name", "files");
    await click("Connect");
    expect(problem()).toBe("A server named 'files' already exists.");
    await type("name", "other");
    for (const env of ["[1]", "null", "{nope"]) {
      await type("env JSON", env);
      await click("Connect");
      expect(problem()).toBe("Env must be a JSON object.");
    }
    expect(h.api.mcpStartServer).not.toHaveBeenCalled();
    await type("env JSON", "");
    h.api.mcpStartServer.mockRejectedValue("not found");
    await click("Connect");
    expect(problem()).toBe("not found");
    expect(field("name")!.value).toBe("other");
    expect(button("Connect").disabled).toBe(false);
    await click("Cancel");
    expect(field("name")).toBeUndefined();
  });

  it("takes the server back when it cannot be saved", async () => {
    h.save.mockRejectedValue("disk full");
    await draw();
    await click("+ Add manually");
    await type("name", "files");
    await click("Connect");
    expect(problem()).toBe(
      "Couldn't save 'files', so it was not added: disk full",
    );
    expect(h.api.mcpRemoveServer).toHaveBeenCalledExactlyOnceWith("files");
    expect(rows()).toEqual([]);
    expect(field("name")!.value).toBe("files");
  });

  it("connects a remote server with a token, or in the browser", async () => {
    await draw();
    await click("+ Add manually");
    await click(box.querySelectorAll<HTMLElement>('[type="radio"]')[1]);
    await type("name", "web");
    await click("Connect");
    expect(problem()).toBe("Remote URL required.");
    await click("Connect with browser");
    expect(problem()).toBe("Remote URL required.");
    expect(h.api.mcpOauthConnect).not.toHaveBeenCalled();
    await type("https://", " https://x.example/mcp ");
    await type("bearer token", "secret");
    await click("Connect");
    expect(h.api.mcpStartRemoteServer).toHaveBeenCalledExactlyOnceWith(
      "web",
      "https://x.example/mcp",
      "secret",
    );
    const web = {
      name: "web",
      command: "",
      url: "https://x.example/mcp",
      enabled: true,
    };
    // The token itself is not written to the settings.
    expect(saved()).toEqual([web]);

    await click("+ Add manually");
    await click(box.querySelectorAll<HTMLElement>('[type="radio"]')[1]);
    await type("name", "web");
    await type("https://", "https://y.example/mcp");
    await click("Connect with browser");
    expect(problem()).toBe("A server named 'web' already exists.");
    await type("name", "web2");
    await click("Connect with browser");
    expect(h.api.mcpOauthConnect).toHaveBeenCalledExactlyOnceWith(
      "web2",
      "https://y.example/mcp",
    );
    expect(saved()).toEqual([
      web,
      { ...web, name: "web2", url: "https://y.example/mcp" },
    ]);
    expect(field("name")).toBeUndefined();
  });

  it("says what happens to a token saved before, for the last address typed", async () => {
    h.api.mcpRemoteTokenStatus.mockResolvedValue({
      state: "match",
      host: "x.example",
    });
    await draw();
    await click("+ Add manually");
    await click(box.querySelectorAll<HTMLElement>('[type="radio"]')[1]);
    await type("https://", "https://x");
    await wait(200);
    await type("https://", "https://x.example/mcp");
    await wait(299);
    expect(h.api.mcpRemoteTokenStatus).not.toHaveBeenCalled();
    await wait(1);
    expect(h.api.mcpRemoteTokenStatus).toHaveBeenCalledExactlyOnceWith(
      "server",
      "https://x.example/mcp",
    );
    expect(note()).toBe(
      "A token saved for x.example will be used. Paste a new one to replace it.",
    );
    await type("https://", "");
    expect(note()).toBeNull();
  });
});

describe("browsing the registry", () => {
  const entry = (
    id: string,
    over: Partial<McpRegistryEntry> = {},
  ): McpRegistryEntry => ({
    id,
    title: id,
    description: `About ${id}`,
    transport: "package",
    remote_url: null,
    package_registry: "npm",
    package_name: `pkg-${id}`,
    package_args: [],
    env_required: [],
    homepage: null,
    ...over,
  });
  const cards = () =>
    [...box.querySelectorAll(".mcp-card-name")].map((n) => n.textContent);
  const page = (servers: McpRegistryEntry[], next: string | null = null) => ({
    servers,
    next,
  });

  it("searches when typing pauses and drops an older answer", async () => {
    const answers = new Map<string, (p: unknown) => void>();
    h.api.mcpRegistrySearch.mockImplementation(
      (q: string) => new Promise((r) => answers.set(q, r)),
    );
    await draw();
    await click("Browse");
    expect(box.querySelector('[aria-label="Loading registry"]')).not.toBeNull();
    await wait(250);
    await type("Search", "g");
    await wait(100);
    await type("Search", "git ");
    await wait(250);
    expect(h.api.mcpRegistrySearch.mock.calls).toEqual([
      ["", null],
      ["git", null],
    ]);
    await act(async () => answers.get("git")!(page([entry("git")])));
    await act(async () => answers.get("")!(page([entry("any")])));
    expect(cards()).toEqual(["git"]);

    // The search and its results are still there after a look at the other tab.
    await click(/^Installed/);
    await click("Browse");
    expect(field("Search")!.value).toBe("git ");
    expect(cards()).toEqual(["git"]);
  });

  it("adds the next page on Show more", async () => {
    h.api.mcpRegistrySearch.mockImplementation(
      async (_q: string, cursor: string | null) =>
        cursor ? page([entry("b")]) : page([entry("a")], "next"),
    );
    await draw();
    await click("Browse");
    await wait(250);
    await click("Show more");
    expect(h.api.mcpRegistrySearch).toHaveBeenLastCalledWith("", "next");
    expect(cards()).toEqual(["a", "b"]);
    expect(() => button("Show more")).toThrow();
  });

  it("says when nothing was found or the registry did not answer", async () => {
    await draw();
    await click("Browse");
    await wait(250);
    expect(box.textContent).toContain("No servers found.");
    h.api.mcpRegistrySearch.mockRejectedValueOnce("offline");
    await type("Search", "x");
    await wait(250);
    expect(problem()).toBe("offline");
    await click(/^Installed/);
    expect(problem()).toBeNull();
  });

  it("fills in the form for a package and says what is missing", async () => {
    h.settings = { mcp_servers: [local("git"), local("taken")] };
    h.api.mcpRegistrySearch.mockResolvedValue(
      page([
        entry("git"),
        entry("me/taken", {
          package_args: ["--dir", "<folder>"],
          env_required: ["API_KEY"],
        }),
      ]),
    );
    await draw();
    await click("Browse");
    await wait(250);
    // The entry this user already has.
    expect(button(/^Added/).disabled).toBe(true);
    await click("Add");
    expect(field("name")!.value).toBe("taken-2");
    expect(field("command")!.value).toBe("npx");
    expect(field("args")!.value).toBe("-y pkg-me/taken --dir <folder>");
    expect(field("env JSON")!.value).toBe('{"API_KEY":""}');
    expect(note()).toBe(
      "Before you connect, fill in a value for <folder> in the arguments and API_KEY in the env JSON.",
    );

    // Looking on closes the form.
    await click("Browse");
    await click(/^Installed/);
    expect(field("name")).toBeUndefined();
    expect(note()).toBeNull();
  });

  it("fills in the form for a remote server and a Python package", async () => {
    h.api.mcpRegistrySearch.mockResolvedValue(
      page([
        entry("web", {
          transport: "remote",
          remote_url: "https://x.example/mcp",
          package_registry: null,
          package_name: null,
        }),
        entry("py", { package_registry: "pypi" }),
      ]),
    );
    await draw();
    await click("Browse");
    await wait(250);
    await click("Add");
    expect(field("name")!.value).toBe("web");
    expect(field("https://")!.value).toBe("https://x.example/mcp");
    await click("Browse");
    await click([...box.querySelectorAll<HTMLElement>(".mcp-card button")][1]);
    expect(field("command")!.value).toBe("uvx");
    expect(field("args")!.value).toBe("pkg-py");
  });

  it("only links to a server this app cannot start", async () => {
    h.api.mcpRegistrySearch.mockResolvedValue(
      page([
        entry("odd", {
          package_registry: "oci",
          homepage: "https://odd.example",
        }),
        entry("bare", { transport: "unknown", package_name: null }),
      ]),
    );
    await draw();
    await click("Browse");
    await wait(250);
    const [odd, bare] = [
      ...box.querySelectorAll<HTMLButtonElement>(".mcp-card button"),
    ];
    expect(bare.disabled).toBe(true);
    await click(odd);
    expect(h.api.openExternal).toHaveBeenCalledExactlyOnceWith(
      "https://odd.example",
    );
  });
});
