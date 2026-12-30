import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ServerStatus } from "../../types";

/*
 * PrivacyPanel states where the active chat model runs. The verdict must come
 * from the live chat status (the shapes App really holds, including the
 * frontend-built custom/openrouter statuses) and the shared locality test.
 */

const apiMocks = vi.hoisted(() => ({
  agentGetWorkspace: vi.fn(async () => "/Users/me/proj"),
  agentWorkspaceStatus: vi.fn(async () => ({
    workspace_root: "/Users/me/proj" as string | null,
    unavailable: null as string | null,
  })),
  agentWriteFoldersList: vi.fn(async () => [] as unknown[]),
  agentSandboxStatus: vi.fn(async () => ({
    active: true,
    reason: null as string | null,
  })),
  settingsGet: vi.fn(async () => ({}) as Record<string, unknown>),
  settingsSet: vi.fn(async () => ({})),
  webProxyStatus: vi.fn(async () => ({
    enabled: false,
    url: null as string | null,
    reachable: null as boolean | null,
    remote_dns: false,
    needs_confirmation: false,
    held: null as string | null,
    not_covered: [] as string[],
  })),
  webProxyResume: vi.fn(async () => {}),
  // The daemon reports the test models as running on this Mac.
  modelMetadata: vi.fn(async () => ({
    context_length: null,
    vision: null,
    remote: false,
    source: "ollama",
  })),
}));
vi.mock("../../lib/tauri-api", () => ({ api: apiMocks }));
vi.mock("../AuditLog", () => ({ AuditLog: () => null }));

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
  },
});

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import {
  PrivacyPanel,
  PANEL_ASKS_FIRST_TOOLS,
  PANEL_NO_PROMPT_TOOLS,
} from "../PrivacyPanel";
import { registerCustomBackendHosts } from "../../lib/model-locality";
import { DANGEROUS_TOOLS } from "../../lib/agent-loop/dispatch";

function st(backend: string | null, model: string | null): ServerStatus {
  return {
    running: backend != null,
    ready: backend != null,
    model,
    backend,
    host: "",
    port: 0,
    last_error: null,
  };
}

describe("PrivacyPanel trust labeling", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    registerCustomBackendHosts([
      { id: "cb-remote", base_url: "https://api.example.com/v1", name: "Ex" },
      { id: "cb-local", base_url: "http://127.0.0.1:1234/v1", name: "LM" },
      { id: "cb-lan", base_url: "http://192.168.1.20:8000/v1", name: "Box" },
    ]);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function mount(status: ServerStatus | null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <PrivacyPanel open={true} onClose={() => {}} status={status} />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  const verdict = () =>
    container.querySelector('[data-testid="privacy-verdict"]')?.textContent ??
    "";

  it("labels a local Ollama model as local", async () => {
    await mount(st("ollama", "llama3.1:8b"));
    expect(verdict()).toContain("Local model active");
    expect(verdict()).not.toContain("Cloud");
  });

  it("does not call an Ollama model local when nothing can say where it runs", async () => {
    apiMocks.modelMetadata.mockResolvedValueOnce({
      context_length: null,
      vision: null,
      remote: null as unknown as false,
      source: "",
    });
    await mount(st("ollama", "renamed-copy:latest"));
    expect(verdict()).not.toContain("Local model active");
    expect(verdict()).toContain("Model not confirmed to run on this Mac");
    expect(verdict()).not.toContain("Cloud model active");
  });

  it("labels mlx and a localhost custom backend as local", async () => {
    await mount(st("mlx", "mlx-community/x"));
    expect(verdict()).toContain("Local model active");
    act(() => root.unmount());
    container.remove();
    await mount(st("custom", "cb-local"));
    expect(verdict()).toContain("Local model active");
  });

  it("labels both Ollama cloud tag forms as cloud", async () => {
    for (const m of ["glm-4.6:cloud", "gpt-oss:120b-cloud"]) {
      await mount(st("ollama", m));
      expect(verdict(), m).toContain("Cloud model active");
      expect(verdict(), m).toContain("ollama.com");
      act(() => root.unmount());
      container.remove();
    }
    await mount(null);
  });

  it("labels OpenRouter and a remote custom backend as cloud", async () => {
    await mount(st("openrouter", "anthropic/x"));
    expect(verdict()).toContain("OpenRouter");
    act(() => root.unmount());
    container.remove();
    await mount(st("custom", "cb-remote"));
    expect(verdict()).toContain("Cloud model active");
    expect(verdict()).toContain("api.example.com");
  });

  it("does not call a custom backend on another machine 'on this Mac'", async () => {
    await mount(st("custom", "cb-lan"));
    expect(verdict()).toContain("Model on another machine active");
    expect(verdict()).toContain("192.168.1.20");
    expect(verdict()).not.toContain("processed on this Mac");
    expect(verdict()).toContain("are not sent");
  });

  it("does not claim local when no model is running", async () => {
    await mount(null);
    expect(verdict()).toContain("No model running");
    expect(verdict()).not.toContain("Local model active");
  });

  it("names private context that is shared with cloud models", async () => {
    localStorage.setItem("froglips.cloudShare.memories", "1");
    await mount(st("ollama", "glm-4.6:cloud"));
    expect(verdict()).toContain("recalled memories");
  });

  it("flags auto-routes that point at cloud models", async () => {
    localStorage.setItem("chat.autoRoute", "1");
    localStorage.setItem(
      "chat.routeConfigs",
      JSON.stringify([
        {
          id: "c1",
          label: "Main",
          createdAt: 1,
          updatedAt: 1,
          routes: [
            {
              id: "r1",
              label: "Coder",
              whenToUse: "code",
              model: "qwen3-coder:480b-cloud",
              backend: "ollama",
            },
          ],
        },
      ]),
    );
    localStorage.setItem("chat.activeConfigId", "c1");
    await mount(st("ollama", "llama3.1:8b"));
    const routes = container.querySelector(
      '[data-testid="privacy-cloud-routes"]',
    );
    expect(routes?.textContent).toContain("qwen3-coder:480b-cloud");
  });

  it("shows the confined workspace path", async () => {
    await mount(st("ollama", "llama3.1:8b"));
    expect(container.textContent).toContain("/Users/me/proj");
  });

  it("with no folder chosen, says file access is the home folder", async () => {
    apiMocks.agentWorkspaceStatus.mockResolvedValueOnce({
      workspace_root: null,
      unavailable: null,
    });
    await mount(st("ollama", "llama3.1:8b"));
    const ws = container.querySelector('[data-testid="privacy-workspace"]');
    expect(ws?.textContent).toContain("home folder");
    expect(ws?.textContent).not.toContain("full filesystem");
  });

  it("an unreachable folder is shown with file tools off", async () => {
    apiMocks.agentWorkspaceStatus.mockResolvedValueOnce({
      workspace_root: null,
      unavailable: "/Volumes/Drive/proj",
    });
    await mount(st("ollama", "llama3.1:8b"));
    const ws = container.querySelector('[data-testid="privacy-workspace"]');
    expect(ws?.textContent).toContain("/Volumes/Drive/proj");
    expect(ws?.textContent).toContain("unavailable");
  });

  it("shows when the shell sandbox is off and why", async () => {
    apiMocks.agentSandboxStatus.mockResolvedValueOnce({
      active: false,
      reason: "sandbox-exec missing",
    });
    await mount(st("ollama", "llama3.1:8b"));
    const sb = container.querySelector('[data-testid="privacy-sandbox"]');
    expect(sb?.textContent).toContain("off");
    expect(sb?.textContent).toContain("sandbox-exec missing");
    expect(sb?.textContent).toContain("refused");
  });

  it("says where sandboxed commands may write, with the added folders", async () => {
    apiMocks.agentWriteFoldersList.mockResolvedValueOnce([
      { path: "/Users/u/site", refused: null },
      { path: "/Users/u/old", refused: "it is protected" },
    ]);
    await mount(st("ollama", "llama3.1:8b"));
    const sb = container.querySelector('[data-testid="privacy-sandbox"]');
    expect(sb?.textContent).toContain("write only in the workspace");
    expect(sb?.textContent).toContain("/Users/u/site");
    expect(sb?.textContent).not.toContain("/Users/u/old");
    expect(sb?.textContent).toContain("clipboard");
  });

  it("says requests to sites you did not name ask once content is read", async () => {
    await mount(st("ollama", "llama3.1:8b"));
    const claim = container.querySelector(
      '[data-testid="privacy-confirm-claim"]',
    );
    expect(claim?.textContent).toContain("did not name asks first");
    expect(claim?.textContent).not.toContain("can run without asking");
  });
});

describe("PrivacyPanel confirmation claims match the tool registry", () => {
  it("every tool the panel says asks first is confirmation-gated", () => {
    for (const t of PANEL_ASKS_FIRST_TOOLS) {
      expect(DANGEROUS_TOOLS.has(t), t).toBe(true);
    }
  });
  it("tools the panel says run without a prompt are not gated per call", () => {
    for (const t of PANEL_NO_PROMPT_TOOLS) {
      expect(DANGEROUS_TOOLS.has(t), t).toBe(false);
    }
  });
});

describe("PrivacyPanel proxy confirmation", () => {
  const PROXY = "socks5h://10.0.0.2:1080";
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function mount(needsConfirmation: boolean, confirmed: string | null) {
    apiMocks.settingsGet.mockResolvedValue({
      web_proxy: PROXY,
      web_proxy_confirmed: confirmed,
    });
    apiMocks.webProxyStatus.mockResolvedValue({
      enabled: true,
      url: PROXY,
      reachable: true,
      remote_dns: true,
      needs_confirmation: needsConfirmation,
      held: null,
      not_covered: [],
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<PrivacyPanel open={true} onClose={() => {}} status={null} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it("asks for a proxy that is not Tor and saves the answer for that proxy", async () => {
    await mount(true, null);
    const box = container.querySelector(
      '[data-testid="proxy-confirm"] input',
    ) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await act(async () => {
      box.click();
    });
    expect(apiMocks.settingsSet).toHaveBeenCalledWith({
      web_proxy_confirmed: PROXY,
    });
  });

  it("does not ask when the proxy needs no confirmation", async () => {
    await mount(false, null);
    expect(container.querySelector('[data-testid="proxy-confirm"]')).toBeNull();
  });

  it("lets a confirmation be taken back", async () => {
    await mount(false, PROXY);
    const box = container.querySelector(
      '[data-testid="proxy-confirm"] input',
    ) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await act(async () => {
      box.click();
    });
    expect(apiMocks.settingsSet).toHaveBeenCalledWith({
      web_proxy_confirmed: null,
    });
  });
});

describe("PrivacyPanel proxy coverage", () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function mount(
    held: string | null,
    notCovered: string[],
    extra: Record<string, unknown> = {},
  ) {
    apiMocks.settingsGet.mockResolvedValue({});
    apiMocks.webProxyStatus.mockResolvedValue({
      enabled: false,
      url: null,
      reachable: null,
      remote_dns: false,
      needs_confirmation: false,
      held,
      not_covered: notCovered,
      ...extra,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<PrivacyPanel open={true} onClose={() => {}} status={null} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  function save() {
    return [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Save",
    )!;
  }

  it("names the paths the proxy does not cover yet", async () => {
    await mount(null, ["remote MCP servers", "chat connectors"]);
    const line = container.querySelector('[data-testid="proxy-not-covered"]');
    expect(line?.textContent).toContain("remote MCP servers; chat connectors");
    expect(container.textContent).toContain("keeps the setting it started with");
  });

  it("explains a pause and ends it only when the user saves a choice", async () => {
    await mount("settings could not be read", []);
    expect(
      container.querySelector('[data-testid="proxy-held"]')?.textContent,
    ).toContain("settings could not be read");
    expect(apiMocks.webProxyResume).not.toHaveBeenCalled();
    await act(async () => save().click());
    expect(apiMocks.settingsSet).toHaveBeenCalledWith({ web_proxy: null });
    expect(apiMocks.webProxyResume).toHaveBeenCalledTimes(1);
  });

  it("says how each program Froglips starts treats the proxy", async () => {
    await mount(null, []);
    for (const program of ["Ollama service", "Hugging", "llmpm"]) {
      expect(container.textContent).toContain(program);
    }
    expect(container.textContent).toContain(
      "the MLX server looks nothing up online",
    );
    expect(container.textContent).toContain(
      "The Ollama service Froglips started keeps running after Froglips quits; Froglips restarts it when the proxy setting changes",
    );
    expect(container.textContent).toContain(
      "started another way, such as the Ollama app, keeps its own setting",
    );
    expect(container.textContent).toContain(
      "Froglips asks once per session before sending to them through a service that does not use it, and refuses when nobody can answer",
    );
  });

  it("keeps a saved choice when the pause cannot be recorded for the next launch", async () => {
    await mount("settings could not be read", []);
    apiMocks.webProxyResume.mockRejectedValueOnce(
      "Froglips asks again at the next launch",
    );
    await act(async () => save().click());
    expect(container.textContent).toContain("Proxy disabled");
    expect(container.textContent).toContain("asks again at the next launch");
    expect(container.textContent).not.toContain("Couldn't save");
  });

  it("names a proxy from macOS settings that Froglips does not use", async () => {
    await mount(null, [], {
      system_proxy: {
        label: "the HTTPS proxy proxy.corp.example:3128",
        url: "http://proxy.corp.example:3128",
      },
    });
    const hint = container.querySelector('[data-testid="proxy-system"]');
    expect(hint?.textContent).toContain(
      "macOS network settings use the HTTPS proxy proxy.corp.example:3128",
    );
    expect(hint?.textContent).toContain("go out directly");
    expect(hint?.textContent).toContain("enter http://proxy.corp.example:3128");
  });

  it("shows no macOS proxy hint when macOS uses none", async () => {
    await mount(null, [], { system_proxy: null });
    expect(container.querySelector('[data-testid="proxy-system"]')).toBeNull();
    expect(container.textContent).toContain(
      "follow their own proxy settings",
    );
  });

  it("does not resume anything when nothing is paused", async () => {
    await mount(null, []);
    await act(async () => save().click());
    expect(apiMocks.webProxyResume).not.toHaveBeenCalled();
  });
});

describe("PrivacyPanel controls", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onClose = vi.fn();
  const PROXY = {
    enabled: true,
    url: "socks5h://127.0.0.1:9050",
    reachable: true as boolean | null,
    remote_dns: true,
    needs_confirmation: false,
    held: null,
    not_covered: [],
  };
  const NO_PROXY = { ...PROXY, enabled: false, url: null, reachable: null };

  beforeEach(async () => {
    localStorage.clear();
    apiMocks.settingsGet.mockResolvedValue({});
    apiMocks.webProxyStatus.mockResolvedValue(NO_PROXY as never);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function mount(status: ServerStatus | null = null) {
    await act(async () => {
      root.render(<PrivacyPanel open={true} onClose={onClose} status={status} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find(
      (b) => b.textContent === text,
    )!;
  const field = () =>
    container.querySelector<HTMLInputElement>(".privacy-proxy-input")!;
  async function type(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(field(), value);
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const press = (text: string) => act(async () => button(text).click());

  it("a sharing switch is saved and shown in the verdict", async () => {
    await mount(st("ollama", "glm-4.6:cloud"));
    const verdict = () =>
      container.querySelector('[data-testid="privacy-verdict"]')!.textContent;
    expect(verdict()).toContain("are not sent");
    const row = [...container.querySelectorAll("label")].find((l) =>
      l.textContent!.includes("Send my indexed document excerpts"),
    )!;
    await act(async () => row.querySelector("input")!.click());
    expect(localStorage.getItem("froglips.cloudShare.documents")).toBe("1");
    expect(verdict()).toContain("Also sent: indexed document excerpts.");
  });

  it("saves a proxy and says what goes through it", async () => {
    await mount();
    apiMocks.webProxyStatus.mockResolvedValue(PROXY as never);
    await type("  socks5h://127.0.0.1:9050 ");
    await press("Save");
    expect(apiMocks.settingsSet).toHaveBeenCalledWith({
      web_proxy: "socks5h://127.0.0.1:9050",
    });
    expect(container.textContent).toContain(
      "Saved. New requests go through the proxy.",
    );
    expect(
      container.querySelector('[data-testid="proxy-status"]')!.textContent,
    ).toContain("Proxy reachable");
  });

  it("says why a proxy could not be saved", async () => {
    await mount();
    apiMocks.settingsSet.mockRejectedValueOnce("disk full");
    await press("Save");
    expect(container.textContent).toContain("Couldn't save: disk full");
    expect(button("Save").disabled).toBe(false);
  });

  it("Test always answers", async () => {
    await mount();
    await press("Test");
    expect(container.textContent).toContain("No proxy configured");
    await type("socks5h://127.0.0.1:9050");
    await press("Test");
    expect(container.textContent).toContain("No proxy saved yet");
    apiMocks.webProxyStatus.mockResolvedValue(PROXY as never);
    await press("Test");
    expect(container.textContent).toContain(
      "● Reachable — socks5h://127.0.0.1:9050 is answering.",
    );
    apiMocks.webProxyStatus.mockResolvedValue({
      ...PROXY,
      reachable: false,
    } as never);
    await press("Test");
    expect(container.textContent).toContain("● NOT reachable");
    expect(container.textContent).toContain("requests will FAIL");
    apiMocks.webProxyStatus.mockRejectedValueOnce("gone");
    await press("Test");
    expect(container.textContent).toContain("Couldn't check proxy status: gone");
  });

  it("Save says it is saving only while it saves", async () => {
    const status = { ...PROXY, needs_confirmation: true };
    apiMocks.webProxyStatus.mockResolvedValue(status as never);
    await mount();
    const save = () =>
      container.querySelector<HTMLButtonElement>(".is-primary")!;
    /** Holds back the next answer of `mock` until the result is called. */
    const hold = (mock: { mockReturnValueOnce: (v: never) => unknown }) => {
      let give!: (v: unknown) => void;
      mock.mockReturnValueOnce(new Promise((r) => (give = r)) as never);
      return (v: unknown) => act(async () => give(v));
    };

    let done = hold(apiMocks.webProxyStatus);
    await press("Test");
    expect(save().textContent).toBe("Save");
    expect(save().disabled).toBe(true);
    await done(status);

    done = hold(apiMocks.settingsSet);
    const box = container.querySelector<HTMLInputElement>(
      '[data-testid="proxy-confirm"] input',
    )!;
    await act(async () => box.click());
    expect(save().textContent).toBe("Save");
    expect(save().disabled).toBe(true);
    await done({});

    done = hold(apiMocks.settingsSet);
    await press("Save");
    expect(save().textContent).toBe("Saving…");
    expect(button("Test").disabled).toBe(true);
    await done({});
    expect(save().textContent).toBe("Save");
    expect(save().disabled).toBe(false);
  });

  it("closes from its button and from a click beside it", async () => {
    await mount();
    await act(async () =>
      container.querySelector<HTMLElement>('[aria-label="Close"]')!.click(),
    );
    const overlay = container.querySelector<HTMLElement>(".dashboard-overlay")!;
    await act(async () => {
      overlay.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      overlay.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
