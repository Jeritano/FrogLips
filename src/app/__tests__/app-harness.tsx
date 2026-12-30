/**
 * Mounts the whole App for tests: the pages, the chat and the model picker are
 * stand-ins that count their mounts and draws; the shell around them, its
 * windows, hooks and notices are the real ones.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { h, type Handler } from "./app-stand-ins";
import type { Conversation, ServerStatus } from "../../types";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const standIns = vi.hoisted(() => () => import("./app-stand-ins"));

vi.mock("../../lib/tauri-api", async (orig) => {
  const { h } = await standIns();
  return {
    ...(await orig<typeof import("../../lib/tauri-api")>()),
    api: new Proxy(
      {},
      { get: (_t, k: string) => (h.api[k] ??= vi.fn(async () => undefined)) },
    ),
  };
});
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: Handler) => {
    const { h } = await standIns();
    const set = h.listeners.get(name) ?? new Set();
    h.listeners.set(name, set.add(fn));
    return () => void set.delete(fn);
  },
  emit: async () => {},
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    isFullscreen: async () => false,
    onResized: async () => () => {},
    onMoved: async () => () => {},
  }),
}));

vi.mock("../../components/workflows/WorkflowsPage", async () => ({
  WorkflowsPage: (await standIns()).standIn("workflows"),
}));
vi.mock("../../components/KnowledgeView", async () => ({
  KnowledgeView: (await standIns()).standIn("knowledge"),
}));
vi.mock("../../components/SkillsToolsView", async () => ({
  SkillsToolsView: (await standIns()).standIn("mcp"),
}));
vi.mock("../../components/RoundtableView", async () => ({
  RoundtableView: (await standIns()).standIn("roundtable"),
}));
vi.mock("../../components/MessagingView", async () => ({
  MessagingView: (await standIns()).standIn("messaging"),
}));
vi.mock("../../components/ChatWindow", async (orig) => {
  const { h, standIn } = await standIns();
  if (h.realChat) return await orig<object>();
  return { ChatWindow: standIn("chat") };
});
vi.mock("../../components/BrandMark", async () => ({
  BrandMark: (await standIns()).standIn("brand"),
}));
vi.mock("../../components/SetupWizard", async () => ({
  SetupWizard: (await standIns()).standIn("wizard"),
}));
vi.mock("../../components/ModelPicker", async () => {
  const { h, standIn } = await standIns();
  const Base = standIn("picker");
  return {
    ModelPicker: (props: Record<string, unknown>) => (
      <>
        <Base {...props} />
        <button
          data-shortcut="open-library"
          onClick={() => {
            h.mounts.library = (h.mounts.library ?? 0) + 1;
          }}
        />
        <select data-shortcut="focus-model" />
      </>
    ),
  };
});

// This environment has no localStorage of its own.
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
  },
});

export const ready: ServerStatus = {
  running: true,
  ready: true,
  model: "m",
  backend: "ollama",
  host: "127.0.0.1",
  port: 11434,
  last_error: null,
};

export const conv = (
  id: number,
  more: Partial<Conversation> = {},
): Conversation => ({
  id,
  title: `Chat ${id}`,
  model: null,
  created_at: id,
  ...more,
});

/** Chats the backend holds; the list commands read and change them. */
export const chats = { rows: [] as Conversation[] };

const patch = (id: number, p: Partial<Conversation>) => {
  chats.rows = chats.rows.map((c) => (c.id === id ? { ...c, ...p } : c));
};

/** A returning user with a running model and no chats. */
export function resetApp(): void {
  store.clear();
  h.listeners.clear();
  h.draws = {};
  h.mounts = {};
  h.live = {};
  h.props = {};
  h.extra = {};
  chats.rows = [];
  h.api = {
    serverStatus: vi.fn(async () => ready),
    settingsGet: vi.fn(async () => ({ theme: "dark" })),
    settingsSet: vi.fn(async (p: object) => ({ theme: "dark", ...p })),
    setupCompleteGet: vi.fn(async () => true),
    setupCompleteSet: vi.fn(async () => null),
    listConversations: vi.fn(async () => chats.rows),
    deleteConversation: vi.fn(async (id: number) => {
      chats.rows = chats.rows.filter((c) => c.id !== id);
    }),
    renameConversation: vi.fn(async (id: number, title: string) =>
      patch(id, { title }),
    ),
    setConversationPinned: vi.fn(async (id: number, pinned: boolean) =>
      patch(id, { pinned }),
    ),
    setConversationTags: vi.fn(async (id: number, tags: string | null) =>
      patch(id, { tags }),
    ),
    searchMessages: vi.fn(async () => []),
    healthSnapshot: vi.fn(async () => []),
    ramPressure: vi.fn(async () => [1, 0, 0]),
    dbUnavailableNotice: vi.fn(async () => null),
    dbRecoveryNotice: vi.fn(async () => null),
    listMemories: vi.fn(async () => []),
    agentWorkspaceStatus: vi.fn(async () => ({
      workspace_root: null,
      unavailable: null,
    })),
    agentWriteFoldersList: vi.fn(async () => []),
    mcpListServers: vi.fn(async () => []),
    listMessages: vi.fn(async () => []),
    modelPerfSummary: vi.fn(async () => []),
  };
}

let root: Root | null = null;
let box: HTMLDivElement | null = null;

/** Let started work (commands, lazy pages, timers due now) finish. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await vi.dynamicImportSettled();
    });
  }
}

export async function mountApp(): Promise<void> {
  const { default: App } = await import("../../App");
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  await act(async () => root!.render(<App />));
  await settle();
}

export async function unmountApp(): Promise<void> {
  await act(async () => root?.unmount());
  root = null;
  box?.remove();
  box = null;
}

export const q = <T extends HTMLElement = HTMLElement>(sel: string) =>
  document.querySelector<T>(sel);
export const id = <T extends HTMLElement = HTMLElement>(testId: string) =>
  q<T>(`[data-testid="${testId}"]`);
/** The open window (dialog) with this accessible name. */
export const dialog = (name: string) =>
  q(`[role="dialog"][aria-label="${name}"]`);
export const rows = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-testid="conv-item"]'));
export const titles = () =>
  rows().map((r) => r.querySelector(".conv-title-text")?.textContent);
export const button = (text: string) =>
  Array.from(document.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(text),
  );
/** False for something a hidden page draws. */
export const shown = (el: Element | null) => {
  for (let e = el; e instanceof HTMLElement; e = e.parentElement)
    if (e.hidden || e.style.display === "none") return false;
  return !!el;
};

export async function click(el: Element | null | undefined): Promise<void> {
  if (!el) throw new Error("nothing to click");
  await act(async () => (el as HTMLElement).click());
  await settle();
}

export async function fire(
  el: Element | Window | Document,
  event: Event,
): Promise<Event> {
  await act(async () => void el.dispatchEvent(event));
  await settle();
  return event;
}

/** A key pressed in `el`, or with nothing focused. */
export const press = (
  key: string,
  init: KeyboardEventInit = {},
  el: Element = document.body,
) =>
  fire(
    el,
    new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    }),
  );

export async function type(
  el: HTMLInputElement | null,
  value: string,
): Promise<void> {
  if (!el) throw new Error("nothing to type in");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      el,
      value,
    );
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}

/** An event from the backend. */
export async function backend(name: string, payload: unknown): Promise<void> {
  await act(async () => {
    for (const fn of h.listeners.get(name) ?? []) fn({ payload });
  });
  await settle();
}

export async function rightClick(el: Element, x = 40, y = 60): Promise<void> {
  await fire(
    el,
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
    }),
  );
}
