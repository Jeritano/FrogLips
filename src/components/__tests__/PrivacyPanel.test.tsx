import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

/*
 * PrivacyPanel decides the "100% local" vs "Cloud model active" trust label
 * from the active backend (LOCAL_BACKENDS.has). That's a security-facing claim,
 * so it's pinned here: adding a cloud backend without updating LOCAL_BACKENDS
 * would mislabel it as local and fail this test. The embedded AuditLog is
 * stubbed (its own data path is out of scope).
 */

const apiMocks = vi.hoisted(() => ({
  serverStatus: vi.fn(),
  agentGetWorkspace: vi.fn(async () => "/Users/me/proj"),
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
}));
vi.mock("../../lib/tauri-api", () => ({ api: apiMocks }));
vi.mock("../AuditLog", () => ({ AuditLog: () => null }));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { PrivacyPanel } from "../PrivacyPanel";

function status(backend: string | null) {
  return {
    running: backend != null,
    ready: backend != null,
    model: backend ? "m" : null,
    backend,
    host: "",
    port: 0,
    last_error: null,
  };
}

describe("PrivacyPanel trust labeling", () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function mount() {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<PrivacyPanel open={true} onClose={() => {}} />);
    });
    // Flush the two sequential async awaits in the open-effect.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it("labels a local backend (ollama) 100% local", async () => {
    apiMocks.serverStatus.mockResolvedValue(status("ollama"));
    await mount();
    expect(container.textContent).toContain("100% local");
    expect(container.textContent).not.toContain("Cloud model active");
  });

  it("labels mlx / native as local too", async () => {
    for (const b of ["mlx", "native"]) {
      apiMocks.serverStatus.mockResolvedValue(status(b));
      await mount();
      expect(container.textContent, b).toContain("100% local");
      act(() => root.unmount());
      container.remove();
    }
    // re-mount so afterEach has a live root to unmount
    apiMocks.serverStatus.mockResolvedValue(status("native"));
    await mount();
  });

  it("labels a cloud backend (openrouter) as cloud, not local", async () => {
    apiMocks.serverStatus.mockResolvedValue(status("openrouter"));
    await mount();
    expect(container.textContent).toContain("Cloud model active");
    expect(container.textContent).not.toContain("100% local");
  });

  it("treats no running model as local (nothing leaves the machine)", async () => {
    apiMocks.serverStatus.mockResolvedValue(status(null));
    await mount();
    expect(container.textContent).toContain("100% local");
  });

  it("shows the confined workspace path", async () => {
    apiMocks.serverStatus.mockResolvedValue(status("ollama"));
    await mount();
    expect(container.textContent).toContain("/Users/me/proj");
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
    apiMocks.serverStatus.mockResolvedValue(status(null));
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
      root.render(<PrivacyPanel open={true} onClose={() => {}} />);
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

  async function mount(held: string | null, notCovered: string[]) {
    apiMocks.serverStatus.mockResolvedValue(status(null));
    apiMocks.settingsGet.mockResolvedValue({});
    apiMocks.webProxyStatus.mockResolvedValue({
      enabled: false,
      url: null,
      reachable: null,
      remote_dns: false,
      needs_confirmation: false,
      held,
      not_covered: notCovered,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<PrivacyPanel open={true} onClose={() => {}} />);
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
    expect(container.textContent).toContain("keeps running after Froglips quits");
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

  it("does not resume anything when nothing is paused", async () => {
    await mount(null, []);
    await act(async () => save().click());
    expect(apiMocks.webProxyResume).not.toHaveBeenCalled();
  });
});
