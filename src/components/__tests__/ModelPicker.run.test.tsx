import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const m = vi.hoisted(() => ({
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
  settings: {} as Record<string, unknown>,
  lists: { native: [], mlx: [], ollama: [] } as Record<string, unknown>,
  profile: { total_ram_gb: 32 } as { total_ram_gb: number } | null,
  headroom: null as Record<string, unknown> | null,
  api: {
    listAllModels: vi.fn(),
    modelMetadata: vi.fn(async () => ({})),
    modelDownloadActive: vi.fn(async () => false),
    nativeLoadModel: vi.fn(async () => {}),
    nativeUnloadModel: vi.fn(async () => {}),
    startServer: vi.fn(),
    stopServer: vi.fn(async () => {}),
    serverStatus: vi.fn(),
    settingsSet: vi.fn(async () => ({})),
    systemInfo: vi.fn(async () => null),
  },
}));
vi.mock("../../lib/tauri-api", () => ({ api: m.api }));
vi.mock("../../hooks/useTauriEvent", () => ({
  useTauriEvent: (name: string, fn: (e: { payload: unknown }) => void) => {
    m.handlers.set(name, fn);
  },
}));
vi.mock("../../contexts/SettingsContext", () => ({
  useSettingsField: (pick: (s: unknown) => unknown) => pick(m.settings),
  useSettingsFieldOptional: (pick: (s: unknown) => unknown) => pick(m.settings),
  useUpdateSettingsOptional: () => async () => m.settings,
}));
vi.mock("../../hooks/useHardwareProfile", () => ({
  useHardwareProfile: () => ({
    headroomFor: () => m.headroom,
    profile: m.profile,
  }),
}));
vi.mock("../ModelBrowser", () => ({
  ModelBrowser: (p: {
    onClose: () => void;
    onSelectOpenRouter: (id: string) => void;
  }) => (
    <div data-testid="browser">
      <button data-testid="browser-close" onClick={p.onClose} />
      <button
        data-testid="browser-openrouter"
        onClick={() => p.onSelectOpenRouter("vendor/model")}
      />
    </div>
  ),
}));

import { ModelPicker } from "../ModelPicker";
import type { ServerStatus } from "../../types";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const GB = 1024 ** 3;
const BIG = { id: "org/big", size_bytes: 10 * GB, backend: "mlx" };
const SMALL = { id: "org/small", size_bytes: 2 * GB, backend: "mlx" };
const LLAMA = { id: "llama3:8b", size_bytes: 5 * GB, backend: "ollama" };
const SERVER = {
  id: "srv",
  name: "My server",
  base_url: "http://127.0.0.1:9000/v1",
  model: "served",
};
const running = (model: string, backend: string): ServerStatus => ({
  running: true,
  ready: true,
  model,
  backend,
  host: "",
  port: 0,
  last_error: null,
});
const stopped: ServerStatus = {
  running: false,
  ready: false,
  model: null,
  backend: null,
  host: "",
  port: 0,
  last_error: null,
};

let root: Root;
let box: HTMLElement;
const onStatusChange = vi.fn();
let startSelected: (() => Promise<boolean>) | null = null;
const select = () => box.querySelector("select") as HTMLSelectElement;
const button = (text: string) =>
  [...box.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(text),
  ) as HTMLButtonElement;
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const choose = (value: string) =>
  act(async () => {
    select().value = value;
    select().dispatchEvent(new Event("change", { bubbles: true }));
  });
const emit = (name: string, payload: unknown) =>
  act(async () => m.handlers.get(name)!({ payload }));
const statusText = () => box.querySelector(".status-text")!.textContent;
const errorText = () => box.querySelector(".error span")?.textContent;

async function show(status: ServerStatus | null = null) {
  await act(async () =>
    root.render(
      <ModelPicker
        status={status}
        onStatusChange={onStatusChange}
        exposeStart={(fn) => {
          startSelected = fn;
        }}
      />,
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  m.settings = { custom_backends: [] };
  m.lists = { native: [], mlx: [BIG, SMALL], ollama: [LLAMA] };
  m.profile = { total_ram_gb: 32 };
  m.headroom = null;
  m.api.listAllModels.mockImplementation(async () => m.lists);
  m.api.startServer.mockImplementation(async (model: string, backend: string) =>
    running(model, backend),
  );
  m.api.serverStatus.mockImplementation(async () => stopped);
  startSelected = null;
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

describe("ModelPicker starting and stopping", () => {
  it("starts the picked model and passes its status on", async () => {
    await show();
    await choose("mlx:org/big");
    await click(button("Start"));
    expect(m.api.startServer).toHaveBeenCalledWith("org/big", "mlx");
    expect(onStatusChange).toHaveBeenCalledWith(running("org/big", "mlx"));
    expect(errorText()).toBeUndefined();
  });

  it("says why a model did not come up", async () => {
    await show();
    await choose("mlx:org/big");
    m.api.startServer.mockResolvedValueOnce({
      ...stopped,
      last_error: "no memory",
    });
    await click(button("Start"));
    expect(errorText()).toBe("Could not start mlx: no memory");
    m.api.startServer.mockRejectedValueOnce("spawn failed");
    await click(button("Start"));
    expect(errorText()).toBe(
      'Could not start "org/big" on mlx: spawn failed. Press Start to retry.',
    );
    expect(button("Start").disabled).toBe(false);
  });

  it("does not start a model that is still downloading", async () => {
    await show();
    await choose("mlx:org/big");
    m.api.modelDownloadActive.mockResolvedValueOnce(true);
    await click(button("Start"));
    expect(m.api.startServer).not.toHaveBeenCalled();
    expect(errorText()).toContain('"org/big" is still downloading');
  });

  it("uses an own server without starting anything here", async () => {
    m.settings = { custom_backends: [SERVER] };
    await show();
    await choose("__custom__:srv");
    await click(button("Start"));
    expect(m.api.startServer).not.toHaveBeenCalled();
    expect(onStatusChange).toHaveBeenCalledWith(running("srv", "custom"));
    expect(m.api.settingsSet).toHaveBeenCalledWith({
      last_model: "srv",
      last_backend: "custom",
    });
  });

  it.each([
    ["mlx", "org/big", 1, 0],
    ["native", "org/big", 0, 1],
    ["custom", "srv", 0, 0],
  ])("stops a model on %s", async (backend, model, servers, unloads) => {
    await show(running(model, backend));
    await click(button("Stop"));
    expect(m.api.stopServer).toHaveBeenCalledTimes(servers);
    expect(m.api.nativeUnloadModel).toHaveBeenCalledTimes(unloads);
    expect(onStatusChange).toHaveBeenLastCalledWith(stopped);
  });

  it("swaps the running model for the one that is picked", async () => {
    await show(running("org/big", "mlx"));
    expect(select().value).toBe("mlx:org/big");
    await choose("ollama:llama3:8b");
    expect(m.api.stopServer).toHaveBeenCalledTimes(1);
    expect(m.api.startServer).toHaveBeenCalledWith("llama3:8b", "ollama");
    expect(m.api.stopServer.mock.invocationCallOrder[0]).toBeLessThan(
      m.api.startServer.mock.invocationCallOrder[0],
    );
  });

  it("gives the owner a start for whatever is picked now", async () => {
    await show();
    expect(await startSelected!()).toBe(false);
    await choose("mlx:org/small");
    await act(async () => {
      expect(await startSelected!()).toBe(true);
    });
    expect(m.api.startServer).toHaveBeenCalledWith("org/small", "mlx");
  });
});

describe("ModelPicker showing what runs", () => {
  it("shows a model that was started somewhere else", async () => {
    await show();
    await choose("mlx:org/small");
    await show(running("llama3:8b", "ollama"));
    expect(select().value).toBe("ollama:llama3:8b");
  });

  it("names the state of the engine", async () => {
    await show();
    expect(statusText()).toBe("Stopped");
    await show({ ...running("org/big", "mlx"), ready: false });
    expect(statusText()).toBe("Loading · MLX");
    await show(running("org/big", "mlx"));
    expect(statusText()).toBe("MLX · Running");
    expect(
      box.querySelector('[role="img"]')!.getAttribute("aria-label"),
    ).toBe("Server running");
  });

  it("shows a built-in model loading until it fails", async () => {
    await show();
    await emit("native-loading", "org/big");
    expect(statusText()).toBe("Loading · Native");
    await emit("native-error", { error: "bad file" });
    expect(statusText()).toBe("Stopped");
    expect(errorText()).toBe("Could not load native model: bad file");
  });

  it("shows how a picked model fits this Mac until it runs", async () => {
    m.headroom = {
      tier: "tight",
      label: "Tight fit",
      detail: "~11 GB of your 16 GB",
    };
    await show();
    await choose("mlx:org/big");
    const badge = box.querySelector(".headroom-badge")!;
    expect(badge.textContent).toBe("Tight");
    expect(badge.getAttribute("title")).toBe(
      "Tight fit — ~11 GB of your 16 GB of RAM",
    );
    await show(running("org/big", "mlx"));
    expect(box.querySelector(".headroom-badge")).toBeNull();
    expect(box.querySelector(".cap-badge")).toBeNull();
  });

  it("reports a list that could not be read, and reads it again on Retry", async () => {
    m.lists = { ...m.lists, ollama_error: "not running", mlx_error: "no python" };
    await show();
    expect(errorText()).toBe("Ollama: not running · MLX: no python");
    m.lists = { native: [], mlx: [BIG], ollama: [LLAMA] };
    await click(button("Retry"));
    expect(errorText()).toBeUndefined();
    expect(m.api.listAllModels).toHaveBeenCalledTimes(2);
  });

  it("does not read a fresh list again when the list is opened", async () => {
    await show();
    await act(async () => {
      select().dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      select().focus();
    });
    expect(m.api.listAllModels).toHaveBeenCalledTimes(1);
  });
});

describe("ModelPicker after an engine gave up", () => {
  const gaveUp = {
    model: "org/big",
    backend: "mlx",
    attempts: 3,
    stderr_tail: "killed: 9",
  };
  const panel = () => box.querySelector(".backend-recovery");

  it("offers the same model again, and a smaller one that fits", async () => {
    await show();
    await emit("backend-gave-up", gaveUp);
    expect(panel()!.textContent).toContain(
      "org/big (mlx) kept crashing — auto-restart gave up after 3 attempts.",
    );
    expect(panel()!.querySelector("pre")!.textContent).toBe("killed: 9");
    await click(button("Retry org/big"));
    expect(m.api.startServer).toHaveBeenLastCalledWith("org/big", "mlx");
    expect(panel()).toBeNull();

    await emit("backend-gave-up", gaveUp);
    await click(button("Try smaller"));
    expect(select().value).not.toBe("mlx:org/big");
    expect(m.api.startServer).toHaveBeenLastCalledWith("llama3:8b", "ollama");
    expect(select().value).toBe("ollama:llama3:8b");
  });

  it("gives the reason when the model could not be started at all", async () => {
    m.profile = null;
    await show();
    await emit("backend-gave-up", { ...gaveUp, attempts: 0 });
    expect(panel()!.textContent).toContain(
      "org/big (mlx) could not be started.",
    );
    expect(panel()!.querySelector(".backend-recovery-hint")!.textContent).toBe(
      "killed: 9",
    );
    expect(button("Try smaller")).toBeUndefined();
    await click(panel()!.querySelector('[aria-label="Dismiss"]')!);
    expect(panel()).toBeNull();
  });
});

describe("ModelPicker and the model library", () => {
  it("opens it from the list and reads the installed models on close", async () => {
    await show();
    await choose("__browse__");
    expect(box.querySelector('[data-testid="browser"]')).not.toBeNull();
    await click(box.querySelector('[data-testid="browser-close"]')!);
    expect(box.querySelector('[data-testid="browser"]')).toBeNull();
    expect(m.api.listAllModels).toHaveBeenCalledTimes(2);
  });

  it("uses an OpenRouter model at once", async () => {
    await show();
    await click(box.querySelector('[data-shortcut="open-library"]')!);
    await click(box.querySelector('[data-testid="browser-openrouter"]')!);
    expect(box.querySelector('[data-testid="browser"]')).toBeNull();
    expect(onStatusChange).toHaveBeenCalledWith(
      running("vendor/model", "openrouter"),
    );
  });
});
