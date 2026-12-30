import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { CustomBackend } from "../../types";

/*
 * A key typed for a plain-http address is only saved after the user agrees to
 * send it unencrypted; https and this Mac need no such choice.
 */

const settings = vi.hoisted(() => ({
  get: vi.fn(async () => ({ custom_backends: [] as CustomBackend[] })),
  update: vi.fn(async (_p: { custom_backends: CustomBackend[] }) => ({})),
}));
vi.mock("../../contexts/SettingsContext", () => ({
  useSettingsGetter: () => settings.get,
  useUpdateSettings: () => settings.update,
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { CustomBackendsSettings } from "../CustomBackendsSettings";

describe("CustomBackendsSettings", () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function render() {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<CustomBackendsSettings />);
    });
  }

  async function mount() {
    await render();
    await act(async () => {
      buttonNamed("+ Add server").click();
    });
  }

  function buttonNamed(text: string): HTMLButtonElement {
    const b = [...container.querySelectorAll("button")].find(
      (x) => x.textContent === text,
    );
    if (!b) throw new Error(`no button ${text}`);
    return b;
  }

  async function type(label: string, value: string) {
    const input = container.querySelector(
      `input[aria-label="${label}"]`,
    ) as HTMLInputElement;
    const set = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    await act(async () => {
      set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function fill(url: string, key: string) {
    await type("Custom backend name", "Box");
    await type("Custom backend base URL", url);
    await type("Custom backend model id", "m");
    await type("Custom backend API key", key);
  }

  function checkbox(text: string): HTMLInputElement | null {
    const label = [...container.querySelectorAll("label")].find((l) =>
      l.textContent?.includes(text),
    );
    return (label?.querySelector("input") as HTMLInputElement) ?? null;
  }

  it("needs the user's choice before a key goes over plain http", async () => {
    await mount();
    await fill("http://192.168.1.5:8000", "sk-1");
    await act(async () => buttonNamed("Add").click());
    expect(settings.update).not.toHaveBeenCalled();
    expect(container.textContent).toContain("unencrypted");

    await act(async () => checkbox("Send key unencrypted")!.click());
    await act(async () => buttonNamed("Add").click());
    const saved = settings.update.mock.calls[0][0].custom_backends[0];
    expect(saved.allow_http_key).toBe(true);
    expect(saved.api_key).toBe("sk-1");
  });

  it("saves https and local servers without asking", async () => {
    await mount();
    await fill("https://api.example.com", "sk-1");
    expect(checkbox("Send key unencrypted")).toBeNull();
    await act(async () => checkbox("Local network")!.click());
    await act(async () => buttonNamed("Add").click());
    const saved = settings.update.mock.calls[0][0].custom_backends[0];
    expect(saved.allow_lan).toBe(true);
    expect(saved.allow_http_key).toBeUndefined();
  });

  it("saves the local-network choice even when it is off", async () => {
    await mount();
    await fill("https://api.example.com", "sk-1");
    await act(async () => buttonNamed("Add").click());
    const saved = settings.update.mock.calls[0][0].custom_backends[0];
    expect(saved.allow_lan).toBe(false);
  });

  it("shows a backend saved before the choice as local, and saves turning it off", async () => {
    settings.get.mockImplementationOnce(async () => ({
      custom_backends: [
        {
          id: "gpu",
          name: "GPU box",
          base_url: "http://gpu.tailnet.ts.net:8000",
          model: "m",
          api_key: null,
        },
      ],
    }));
    await render();
    const lan = checkbox("Local network")!;
    expect(lan.checked).toBe(true);
    await act(async () => lan.click());
    const saved = settings.update.mock.calls[0][0].custom_backends[0];
    expect(saved.allow_lan).toBe(false);
  });

  const LOCAL_HINT = "goes only to a server program installed where";

  it("says before the first chat where a key to a server on this Mac may go", async () => {
    await mount();
    await fill("http://127.0.0.1:8080", "sk-1");
    expect(container.textContent).toContain(LOCAL_HINT);
    expect(container.textContent).toContain("~/.local/bin");
    expect(checkbox("Send key unencrypted")).toBeNull();
    await act(async () => buttonNamed("Add").click());
    expect(settings.update).toHaveBeenCalledTimes(1);
    // Shown on the saved backend too.
    expect(container.textContent).toContain(LOCAL_HINT);
  });

  it("says the same for a local-network address, which may be this Mac's own", async () => {
    await mount();
    for (const url of ["http://192.168.1.20:1234", "http://mac-mini.local:1234"]) {
      await fill(url, "sk-1");
      expect(container.textContent, url).toContain(LOCAL_HINT);
      expect(container.textContent, url).toContain("If this address is this Mac");
    }
    await fill("http://127.0.0.1:1234", "sk-1");
    expect(container.textContent).not.toContain("If this address is this Mac");
  });

  it("does not show the local-key note without a key or for another machine", async () => {
    settings.get.mockImplementationOnce(async () => ({
      custom_backends: [
        {
          id: "lm",
          name: "LM Studio",
          base_url: "http://localhost:1234",
          model: "m",
          api_key: null,
        },
        {
          id: "or",
          name: "Remote",
          base_url: "https://api.example.com",
          model: "m",
          api_key: "__keychain__",
        },
      ],
    }));
    await render();
    expect(container.textContent).not.toContain(LOCAL_HINT);
    await act(async () => buttonNamed("+ Add server").click());
    await fill("https://api.example.com", "sk-1");
    expect(container.textContent).not.toContain(LOCAL_HINT);
    await fill("http://localhost:1234", "");
    expect(container.textContent).not.toContain(LOCAL_HINT);
  });
});

describe("CustomBackendsSettings adding a server", () => {
  let box: HTMLDivElement;
  let r: Root;
  afterEach(() => {
    act(() => r.unmount());
    box.remove();
    vi.clearAllMocks();
  });
  const button = (text: string) =>
    [...box.querySelectorAll("button")].find((b) => b.textContent === text)!;
  const input = (label: string) =>
    box.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  async function fill(name: string, url: string) {
    box = document.createElement("div");
    document.body.appendChild(box);
    r = createRoot(box);
    await act(async () => r.render(<CustomBackendsSettings />));
    await act(async () => button("+ Add server").click());
    const set = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    for (const [label, value] of [
      ["Custom backend name", name],
      ["Custom backend base URL", url],
      ["Custom backend model id", "m"],
    ])
      await act(async () => {
        set.call(input(label), value);
        input(label).dispatchEvent(new Event("input", { bubbles: true }));
      });
    await act(async () => button("Add").click());
  }

  it("avoids the reserved id and lower-cases the scheme", async () => {
    await fill("OpenRouter", "HTTPS://openrouter.ai/api");
    const saved = settings.update.mock.calls[0][0].custom_backends[0];
    expect(saved.id).toBe("openrouter-2");
    expect(saved.base_url).toBe("https://openrouter.ai/api");
  });

  it("keeps what was typed when the save fails", async () => {
    settings.update.mockRejectedValueOnce(new Error("disk full"));
    await fill("Box", "https://api.example.com");
    expect(box.textContent).toContain("disk full");
    expect(input("Custom backend base URL").value).toBe(
      "https://api.example.com",
    );
  });
});
