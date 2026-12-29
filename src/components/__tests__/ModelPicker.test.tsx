import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const m = vi.hoisted(() => ({
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
  settings: {} as Record<string, unknown>,
  lists: { native: [], mlx: [], ollama: [] } as Record<string, unknown>,
  api: {
    listAllModels: vi.fn(),
    modelMetadata: vi.fn(async () => ({})),
    modelDownloadActive: vi.fn(async () => false),
    nativeLoadModel: vi.fn(async () => {}),
    startServer: vi.fn(),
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
  useHardwareProfile: () => ({ headroomFor: () => null, profile: null }),
}));

import { ModelPicker } from "../ModelPicker";
import type { ServerStatus } from "../../types";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const QWEN = "Qwen/Qwen2.5-1.5B-Instruct";
const entry = (backend: string) => ({ id: QWEN, size_bytes: 3e9, backend });

let root: Root;
let box: HTMLElement;
const onStatusChange = vi.fn();
const select = () => box.querySelector("select") as HTMLSelectElement;
const start = () => box.querySelector(".start-btn") as HTMLButtonElement;

async function show(props: { desiredModel?: string; status?: ServerStatus } = {}) {
  await act(async () =>
    root.render(
      <ModelPicker
        status={props.status ?? null}
        onStatusChange={onStatusChange}
        desiredModel={props.desiredModel}
      />,
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  m.settings = { custom_backends: [] };
  m.lists = { native: [entry("native")], mlx: [entry("mlx")], ollama: [] };
  m.api.listAllModels.mockImplementation(async () => m.lists);
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

describe("ModelPicker and the built-in engine", () => {
  it("lists its models and starts one inside the app", async () => {
    await show();
    const group = select().querySelector('optgroup[label="Built-in engine"]');
    expect(group?.textContent).toContain(QWEN);
    await act(async () => {
      select().value = `native:${QWEN}`;
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => start().click());
    expect(m.api.nativeLoadModel).toHaveBeenCalledWith(QWEN);
    expect(m.api.startServer).not.toHaveBeenCalled();
    expect(onStatusChange).toHaveBeenCalledWith(
      expect.objectContaining({ running: true, backend: "native", model: QWEN }),
    );
    expect(m.api.settingsSet).toHaveBeenCalledWith({
      last_model: QWEN,
      last_backend: "native",
    });
  });

  it("picks the model again after a restart", async () => {
    m.settings = { custom_backends: [], last_model: QWEN, last_backend: "native" };
    await show();
    expect(select().value).toBe(`native:${QWEN}`);
  });

  it("goes back to the engine used last for an old chat's model", async () => {
    m.settings = { custom_backends: [], last_model: "other", last_backend: "native" };
    await show({ desiredModel: QWEN });
    expect(select().value).toBe(`native:${QWEN}`);
  });

  it("lists a model that was downloaded while it was loading", async () => {
    m.lists = { native: [], mlx: [], ollama: [] };
    await show();
    expect(select().textContent).not.toContain(QWEN);
    m.lists = { native: [entry("native")], mlx: [], ollama: [] };
    await act(async () => m.handlers.get("native-loaded")!({ payload: QWEN }));
    expect(select().textContent).toContain(QWEN);
  });

  it("works with a list that has no built-in engine models", async () => {
    m.lists = { mlx: [entry("mlx")], ollama: [] };
    await show({ desiredModel: QWEN });
    expect(select().value).toBe(`mlx:${QWEN}`);
    expect(select().querySelector('optgroup[label="Built-in engine"]')).toBeNull();
  });
});

describe("ModelPicker keeps the pick honest", () => {
  const choose = (value: string) =>
    act(async () => {
      select().value = value;
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });

  it("goes back to the running model when the new one is still downloading", async () => {
    m.lists = {
      native: [],
      mlx: [entry("mlx"), { ...entry("mlx"), id: "org/other" }],
      ollama: [],
    };
    m.api.modelDownloadActive.mockResolvedValueOnce(true);
    await show({
      status: {
        running: true,
        ready: true,
        model: QWEN,
        backend: "mlx",
        host: "",
        port: 0,
        last_error: null,
      },
    });
    await choose("mlx:org/other");
    expect(select().value).toBe(`mlx:${QWEN}`);
    expect(m.api.startServer).not.toHaveBeenCalled();
  });

  it("drops a pick that is no longer installed", async () => {
    await show();
    await choose(`native:${QWEN}`);
    expect(start().disabled).toBe(false);
    m.lists = { native: [], mlx: [], ollama: [] };
    await act(async () => m.handlers.get("native-loaded")!({ payload: QWEN }));
    expect(start().disabled).toBe(true);
  });
});
