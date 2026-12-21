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
  agentSandboxStatus: vi.fn(async () => ({
    active: true,
    reason: null as string | null,
  })),
  settingsGet: vi.fn(async () => ({})),
  webProxyStatus: vi.fn(async () => ({
    enabled: false,
    reachable: null,
    url: null,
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
