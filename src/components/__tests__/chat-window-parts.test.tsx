import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatSendConfig } from "../../hooks/useChatSend";
import type { Conversation, Memory, Message, ServerStatus } from "../../types";

const h = vi.hoisted(() => ({
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
  config: null as unknown,
  send: vi.fn(async (_text: string) => {}),
  resend: vi.fn(async (..._a: unknown[]) => {}),
  resumeRun: vi.fn(async (_a: unknown) => {}),
  abort: vi.fn(),
  inject: vi.fn((_text: string) => true),
  saveFile: vi.fn(async (..._a: unknown[]): Promise<string | null> => null),
  pickFolder: vi.fn(async (_o: unknown): Promise<string | null> => null),
  events: new Map<string, Set<(e: { payload: unknown }) => void>>(),
}));
const config = () => h.config as ChatSendConfig;

vi.mock("../../lib/tauri-api", async (orig) => ({
  ...(await orig<typeof import("../../lib/tauri-api")>()),
  api: new Proxy(
    {},
    {
      get: (_t, k: string) => (h.api[k] ??= vi.fn(async () => undefined)),
    },
  ),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    if (!h.events.has(name)) h.events.set(name, new Set());
    h.events.get(name)!.add(fn);
    return () => void h.events.get(name)!.delete(fn);
  },
  emit: async () => {},
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.pickFolder }));
vi.mock("../../lib/save-text-file", () => ({
  saveTextFile: h.saveFile,
  saveErrorText: (e: unknown) => `Couldn't save the file: ${e}`,
}));
vi.mock("../../hooks/useChatSend", () => ({
  useChatSend: (c: unknown) => {
    h.config = c;
    return {
      send: h.send,
      resend: h.resend,
      resumeRun: h.resumeRun,
      abort: h.abort,
      injectSteering: h.inject,
      canSend: () => true,
      liveReply: () => undefined,
    };
  },
}));
vi.mock("../../contexts/SettingsContext", () => {
  const get = async () => ({});
  const set = async () => ({});
  return {
    useSettingsGetter: () => get,
    useUpdateSettings: () => set,
    useUpdateSettingsOptional: () => set,
    useSettings: () => ({}),
    useSettingsField: (sel: (s: null) => unknown) => sel(null),
    useSettingsFieldOptional: (sel: (s: null) => unknown) => sel(null),
  };
});

// localStorage is not provided by this environment.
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

import { ChatWindow } from "../ChatWindow";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const local = {
  running: true,
  backend: "mlx",
  model: "m",
} as ServerStatus;
const cloud = {
  running: true,
  backend: "ollama",
  model: "big:cloud",
} as ServerStatus;
const chat = (id: number): Conversation => ({
  id,
  title: `c${id}`,
  model: null,
  created_at: 0,
});
const said = (id: number, role: Message["role"], content: string): Message =>
  ({ id, conversation_id: 1, role, content, created_at: 0 }) as Message;
const memory = (id: number, content: string) =>
  ({ id, content, scope: "global", tags: null }) as unknown as Memory;

let root: Root;
let box: HTMLDivElement;
type Props = Partial<Parameters<typeof ChatWindow>[0]>;
let shown: Props;
/** Renders with the props given now on top of the ones given before. */
const render = (props: Props = {}) => {
  shown = { ...shown, ...props };
  return act(async () =>
    root.render(
      <ChatWindow
        status={local}
        conversation={null}
        onConversationCreated={() => {}}
        {...shown}
      />,
    ),
  );
};
const q = <T extends HTMLElement = HTMLElement>(id: string) =>
  box.querySelector<T>(`[data-testid="${id}"]`);
const has = (id: string) => !!q(id);
const click = (el: HTMLElement | null | undefined) =>
  act(async () => el!.click());
const button = (text: string) =>
  [...box.querySelectorAll("button")].find((b) =>
    b.textContent!.includes(text),
  );
const type = (el: HTMLInputElement | HTMLTextAreaElement, text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(el),
      "value",
    )!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (el: HTMLElement, key: string, more: KeyboardEventInit = {}) =>
  act(async () => {
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...more }),
    );
  });
const fire = (name: string, payload: unknown) =>
  act(async () => h.events.get(name)?.forEach((fn) => fn({ payload })));
/** A part of the window that is loaded when it is first opened. */
const until = async (there: () => boolean) => {
  for (let i = 0; i < 200 && !there(); i++) {
    await act(async () => new Promise((r) => setTimeout(r, 10)));
  }
  expect(there()).toBe(true);
};

beforeEach(() => {
  h.api = {
    listMessages: vi.fn(async () => []),
    createConversation: vi.fn(async () => 7),
    agentListUndo: vi.fn(async () => []),
    agentWriteFoldersList: vi.fn(async () => []),
    mcpListServers: vi.fn(async () => []),
  };
  for (const f of [h.send, h.resend, h.resumeRun, h.abort, h.inject])
    f.mockClear();
  h.saveFile.mockReset().mockResolvedValue(null);
  h.pickFolder.mockReset().mockResolvedValue(null);
  h.events.clear();
  store.clear();
  shown = {};
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

describe("an agent run that was interrupted", () => {
  const turns = [
    {
      turn_index: 0,
      role: "assistant",
      content: JSON.stringify({
        content: "Looking",
        tool_calls: [{ function: { name: "read_file" } }],
      }),
    },
    { turn_index: 1, role: "tool", tool_name: "read_file", content: "a\n b" },
  ];
  beforeEach(() => {
    h.api.agentRunLatestCheckpoint = vi.fn(async () => ({
      run_id: "r1",
      turns,
      updated_at: 0,
    }));
    h.api.listMessages = vi.fn(async () => [
      said(1, "user", "first"),
      said(2, "assistant", "ok"),
      said(3, "user", "fix it"),
    ]);
  });

  it("is offered folded and goes on only after Resume", async () => {
    store.set("chat.agentMode", "1");
    await render({ conversation: chat(1) });
    expect(has("resume-review-body")).toBe(false);
    await click(q("resume-review-toggle"));
    const list = q("resume-turn-list")!.textContent!;
    expect(list).toContain("Looking → called read_file");
    expect(list).toContain("tool result (read_file): a b");
    expect(h.resumeRun).not.toHaveBeenCalled();
    await click(q("resume-confirm"));
    expect(h.resumeRun).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "fix it", runId: "r1", turns }),
    );
    expect(has("resume-banner")).toBe(false);
  });

  it("is closed for good by Dismiss", async () => {
    await render({ conversation: chat(1) });
    await click(q("resume-dismiss"));
    expect(h.api.agentRunClose).toHaveBeenCalledWith("r1", 1);
    expect(has("resume-banner")).toBe(false);
  });

  it("cannot go on with a cloud model", async () => {
    store.set("chat.agentMode", "1");
    await render({ conversation: chat(1), status: cloud });
    expect(has("resume-cloud-note")).toBe(true);
    expect(q<HTMLButtonElement>("resume-confirm")!.disabled).toBe(true);
  });

  it("is no longer offered in another chat", async () => {
    await render({ conversation: chat(1) });
    await click(q("resume-review-toggle"));
    h.api.agentRunLatestCheckpoint.mockResolvedValue(null);
    await render({ conversation: chat(2) });
    expect(has("resume-banner")).toBe(false);
  });
});

describe("the memories used for a message", () => {
  it("can be opened, moved down and deleted", async () => {
    const onMemoriesChanged = vi.fn();
    await render({ conversation: chat(1), onMemoriesChanged });
    expect(has("recall-pill-wrap")).toBe(false);
    await act(async () =>
      config().setRecalled([memory(1, "likes tea"), memory(2, "has a dog")]),
    );
    expect(q("recall-pill-toggle")!.textContent).toContain(
      "Recalled 2 memories for this turn",
    );
    await click(q("recall-pill-toggle"));
    expect(box.textContent).toContain("likes tea");
    h.api.deleteMemory = vi.fn(async () => {
      throw new Error("busy");
    });
    const deleteFirst = () =>
      [...q("recall-pill-wrap")!.querySelectorAll("button")].find((b) =>
        /delete/i.test(`${b.textContent} ${b.title}`),
      );
    await click(deleteFirst());
    expect(box.textContent).toContain("Delete failed: Error: busy");
    expect(onMemoriesChanged).not.toHaveBeenCalled();
    h.api.deleteMemory.mockResolvedValue(undefined);
    await click(deleteFirst());
    expect(q("recall-pill-toggle")!.textContent).toContain("Recalled 1 memory");
    expect(box.textContent).not.toContain("likes tea");
    expect(onMemoriesChanged).toHaveBeenCalledTimes(1);
    await render({ conversation: chat(2) });
    expect(has("recall-pill-wrap")).toBe(false);
  });
});

describe("asking before a message leaves this Mac", () => {
  const ask = (routeLabel = "Code") =>
    config().confirmCloudSend!({
      reason: "route",
      routeLabel,
      model: "big:cloud",
      provider: "Ollama Cloud",
      place: "runs on Ollama Cloud",
      includes: ["this message"],
    });

  it("passes the answer on, also while another page is open", async () => {
    await render({ conversation: chat(1), active: false });
    let answer!: Promise<boolean>;
    await act(async () => void (answer = ask()));
    expect(q("chat-window")!.hidden).toBe(true);
    expect(q("cloud-send-confirm")!.textContent).toContain(
      "Send this conversation to Ollama Cloud?",
    );
    await click(q("cloud-send-confirm-allow"));
    expect(await answer).toBe(true);
    expect(has("cloud-send-confirm")).toBe(false);
  });

  it("answers no when declined or when a newer question replaces it", async () => {
    await render({ conversation: chat(1) });
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    await act(async () => void (first = ask()));
    await act(async () => void (second = ask("Writing")));
    expect(await first).toBe(false);
    expect(q("cloud-send-confirm")!.textContent).toContain('"Writing"');
    await click(button("Keep it on this Mac"));
    expect(await second).toBe(false);
  });
});

describe("editing a message", () => {
  const field = () =>
    box.querySelector<HTMLTextAreaElement>(
      '[data-testid="edit-message-modal"] textarea',
    )!;
  beforeEach(async () => {
    h.api.listMessages = vi.fn(async () => [
      said(1, "user", "helo"),
      said(2, "assistant", "hi"),
    ]);
    await render({ conversation: chat(1) });
    await click(button("Edit"));
  });

  it("starts in the text and sends it again with Cmd+Enter", async () => {
    expect(field().value).toBe("helo");
    expect(document.activeElement).toBe(field());
    await type(field(), "hello");
    await press(field(), "Enter", { metaKey: true });
    expect(h.api.deleteMessage).toHaveBeenCalledWith(1);
    expect(h.api.deleteMessage).toHaveBeenCalledWith(2);
    expect(h.resend).toHaveBeenCalledWith("hello", [], undefined, undefined);
    expect(has("edit-message-modal")).toBe(false);
  });

  it("changes nothing on Escape", async () => {
    await press(field(), "Escape");
    expect(has("edit-message-modal")).toBe(false);
    expect(h.api.deleteMessage).toBeUndefined();
  });
});

describe("guiding an agent while it works", () => {
  it("queues the text and keeps an unsent draft for the next run", async () => {
    store.set("chat.agentMode", "1");
    await render({ conversation: chat(1) });
    expect(has("steering-row")).toBe(false);
    await act(async () => config().setAgentStatus("thinking"));
    const field = () => q<HTMLInputElement>("steering-input")!;
    await type(field(), "use tabs");
    await press(field(), "Enter");
    expect(h.inject).toHaveBeenCalledWith("use tabs");
    expect(field().value).toBe("");
    expect(has("steering-confirm")).toBe(true);
    await type(field(), "and be");
    await act(async () => config().setAgentStatus("idle"));
    expect(has("steering-row")).toBe(false);
    await act(async () => config().setAgentStatus("thinking"));
    expect(field().value).toBe("and be");
  });

  it("keeps the text when the run could not take it", async () => {
    store.set("chat.agentMode", "1");
    h.inject.mockReturnValueOnce(false);
    await render({ conversation: chat(1) });
    await act(async () => config().setAgentStatus("tool"));
    await type(q<HTMLInputElement>("steering-input")!, "wait");
    await click(q("steering-send"));
    expect(q<HTMLInputElement>("steering-input")!.value).toBe("wait");
    expect(has("steering-confirm")).toBe(false);
  });
});

describe("the row above the message box", () => {
  it("remembers Auto-route and shows where a message went", async () => {
    await render({ conversation: chat(1) });
    await click(button("Auto-route off"));
    expect(store.get("chat.autoRoute")).toBe("1");
    expect(config().routingEnabled).toBe(true);
    const routed = () =>
      act(async () =>
        config().onRouted!({
          label: "Code",
          model: "big:cloud",
          backend: "ollama",
          method: "keyword",
        } as never),
      );
    await routed();
    const chip = () => box.querySelector(".route-chip");
    expect(chip()!.textContent).toContain("→ Code · big:cloud");
    await render({ conversation: chat(2) });
    expect(chip()).toBeNull();
    await routed();
    await click(button("Auto-route on"));
    await click(button("Auto-route off"));
    expect(chip()).toBeNull();
  });

  it("opens the routes, which stay open behind another page", async () => {
    store.set("chat.autoRoute", "1");
    await render({ conversation: chat(1) });
    await click(button("Manage routes"));
    const panel = () => box.querySelector(".routes-panel");
    await until(() => !!panel());
    await render({ active: false });
    expect(panel()).toBeNull();
    await render({ active: true });
    await until(() => !!panel());
    await click(panel()!.querySelector<HTMLElement>('[aria-label="Close"]'));
    expect(panel()).toBeNull();
  });

  it("remembers whether indexed documents are used", async () => {
    await render({ conversation: chat(1) });
    const before = q("rag-context-toggle")!.textContent;
    await click(q("rag-context-toggle"));
    expect(q("rag-context-toggle")!.textContent).not.toBe(before);
    await act(async () => root.unmount());
    root = createRoot(box);
    await render();
    expect(q("rag-context-toggle")!.textContent).not.toBe(before);
  });

  it("puts Compare in place of the message box while a model runs", async () => {
    await render({ conversation: chat(1) });
    await click(q("compare-toggle"));
    expect(store.get("chat.compareMode")).toBe("1");
    expect(has("chat-input")).toBe(false);
    expect(has("agent-toggle")).toBe(false);
    await render({ status: { ...local, running: false } });
    expect(has("chat-input")).toBe(true);
    expect(store.get("chat.compareMode")).toBe("1");
    await render({ status: local });
    expect(has("chat-input")).toBe(false);
    await click(q("compare-toggle"));
    expect(store.get("chat.compareMode")).toBe("0");
    expect(has("chat-input")).toBe(true);
  });
});

describe("Agent mode", () => {
  const on = () => config().agentMode;

  it("comes back with the next model that can use tools", async () => {
    await render({ conversation: chat(1) });
    await click(q("agent-toggle"));
    expect(on()).toBe(true);
    await render({ status: { ...local, backend: "native" } as ServerStatus });
    expect(on()).toBe(false);
    expect(store.get("chat.agentMode")).toBe("1");
    await render({ status: local });
    expect(on()).toBe(true);
    await click(q("agent-toggle"));
    expect(store.get("chat.agentMode")).toBe("0");
  });

  it("asks OpenRouter's list whether the model can use tools", async () => {
    const at = (model: string) =>
      ({ running: true, backend: "openrouter", model }) as ServerStatus;
    h.api.openrouterListModels = vi.fn(async () => [
      { id: "plain", tools: false },
      { id: "able", tools: true },
    ]);
    await render({ conversation: chat(1), status: at("plain") });
    expect(config().agentAvailable).toBe(false);
    await render({ status: at("able") });
    expect(config().agentAvailable).toBe(true);
    await render({ status: at("plain") });
    expect(h.api.openrouterListModels).toHaveBeenCalledTimes(2);
  });

  it("is switched on by the first run, which then asks for a folder", async () => {
    h.pickFolder.mockResolvedValue("/Users/me/work");
    await render({
      conversation: chat(1),
      status: { ...local, running: false, backend: "native" } as ServerStatus,
    });
    await act(async () => {
      window.dispatchEvent(new Event("chat-window:agent-first-run"));
    });
    expect(on()).toBe(false);
    expect(h.pickFolder).not.toHaveBeenCalled();
    await render({ status: local });
    await until(() => !!h.api.agentSetWorkspace);
    expect(h.api.agentSetWorkspace).toHaveBeenCalledWith("/Users/me/work");
    expect(h.pickFolder).toHaveBeenCalledTimes(1);
  });

  it("stays on after the first run, like after a click on the switch", async () => {
    h.pickFolder.mockResolvedValue("/Users/me/work");
    await render({ conversation: chat(1) });
    await act(async () => {
      window.dispatchEvent(new Event("chat-window:agent-first-run"));
    });
    await until(() => !!h.api.agentSetWorkspace);
    expect(on()).toBe(true);
    // Another start of the app.
    await act(async () => root.unmount());
    root = createRoot(box);
    await render();
    expect(on()).toBe(true);
    await click(q("agent-toggle"));
    expect(store.get("chat.agentMode")).toBe("0");
  });

  it("has its settings behind the gear, with the folder and updates", async () => {
    store.set("chat.agentMode", "1");
    h.pickFolder.mockRejectedValue(new Error("no permission"));
    await render({ conversation: chat(1) });
    await click(q("agent-settings-gear"));
    await until(() => has("agent-settings-panel"));
    await click(button("Set…"));
    await until(() =>
      box.textContent!.includes("Workspace picker unavailable: no permission"),
    );
    await click(q("agent-settings-gear"));
    expect(has("agent-settings-panel")).toBe(false);
    await click(q("agent-settings-gear"));
    expect(has("agent-settings-panel")).toBe(true);
  });

  it("shows the project's own policy", async () => {
    store.set("chat.agentMode", "1");
    h.api.agentWorkspaceStatus = vi.fn(async () => ({
      workspace_root: "/w",
    }));
    h.api.policyLoad = vi.fn(async () => ({ notes: "no network" }));
    await render({ conversation: chat(1) });
    expect(h.api.policyLoad).toHaveBeenCalledWith("/w");
    expect(q("agent-policy-chip")!.textContent).toContain("no network");
    await render({ active: false });
    await render({ active: true });
    expect(h.api.policyLoad).toHaveBeenCalledTimes(2);
  });

  it("asks before a tool runs, and Stop answers no", async () => {
    store.set("chat.agentMode", "1");
    await render({ conversation: chat(1) });
    await act(async () => config().setAgentStatus("tool"));
    let answer!: Promise<unknown>;
    await act(async () => {
      answer = config().requestConfirmation(
        "write_file",
        { path: "/w/a.txt", content: "x" },
        "write",
      );
    });
    expect(box.textContent).toContain("/w/a.txt");
    await click(q("stop-btn"));
    expect(await answer).toEqual({ approve: false, reason: "aborted" });
    expect(h.abort).toHaveBeenCalled();
  });
});

describe("the chat's own notices", () => {
  it("reports when a reply starts and ends", async () => {
    const onRunningChange = vi.fn();
    await render({ conversation: chat(1), onRunningChange });
    await act(async () => config().setStreaming("a"));
    await act(async () => config().setStreaming("ab"));
    await act(async () => config().setStreaming(undefined));
    expect(onRunningChange.mock.calls.map((c) => c[0])).toEqual([
      false,
      true,
      false,
    ]);
  });

  it("stops a reply whose model was stopped", async () => {
    await render({ conversation: chat(1) });
    await act(async () => config().setStreaming("half"));
    await render({ status: { ...local, running: false } });
    expect(h.abort).toHaveBeenCalledTimes(1);
    expect(has("stop-btn")).toBe(false);
  });

  it("says that the model is being restarted", async () => {
    await render({
      conversation: chat(1),
      status: {
        ...local,
        last_error: "model server crashed — restarting (attempt 1/3)",
      } as ServerStatus,
    });
    expect(q("backend-restart-notice")!.textContent).toContain("attempt 1/3");
    await render({
      status: { ...local, last_error: "gave up" } as ServerStatus,
    });
    expect(has("backend-restart-notice")).toBe(false);
  });

  it("offers one-click retry for a failed send only", async () => {
    h.api.listMessages = vi.fn(async () => [said(1, "user", "hello")]);
    await render({ conversation: chat(1) });
    await act(async () => config().setErr("Start a model first"));
    expect(button("Retry")).toBeUndefined();
    await act(async () => config().setErr("It stalled. Send again to retry."));
    await click(button("Retry"));
    expect(h.resend).toHaveBeenCalledWith("hello", [], undefined, undefined);
    expect(box.textContent).not.toContain("It stalled");
  });

  it("offers to save code the model left in the chat", async () => {
    await render({ conversation: chat(1) });
    const code = {
      message: "Not saved to a file.",
      code: "print(1)",
      filename: "a.py",
    };
    await act(async () => config().onUnsavedCode!(code));
    h.saveFile.mockRejectedValueOnce("disk full");
    await click(q("unsaved-code-save"));
    expect(box.textContent).toContain("Couldn't save the file: disk full");
    h.saveFile.mockResolvedValueOnce("/w/a.py");
    await click(q("unsaved-code-save"));
    expect(h.saveFile).toHaveBeenLastCalledWith("a.py", "print(1)", null);
    expect(q("unsaved-code-bar")!.textContent).toContain("Saved to /w/a.py");
    expect(has("unsaved-code-save")).toBe(false);
    await act(async () => config().onUnsavedCode!(code));
    await render({ conversation: chat(2) });
    expect(has("unsaved-code-bar")).toBe(false);
  });

  it("tells only the chat the code is from where it was saved", async () => {
    const code = (filename: string) => ({
      message: `${filename} is not saved.`,
      code: "print(1)",
      filename,
    });
    let saved!: (path: string) => void;
    const saveLater = () =>
      h.saveFile.mockReturnValueOnce(new Promise((r) => (saved = r)));

    await render({ conversation: chat(1) });
    await act(async () => config().onUnsavedCode!(code("a.py")));
    saveLater();
    await click(q("unsaved-code-save"));
    await render({ conversation: chat(2) });
    await act(async () => saved("/w/a.py"));
    expect(has("unsaved-code-bar")).toBe(false);

    // Nor does it take the place of what the other chat has to save.
    await render({ conversation: chat(1) });
    await act(async () => config().onUnsavedCode!(code("a.py")));
    saveLater();
    await click(q("unsaved-code-save"));
    await render({ conversation: chat(2) });
    await act(async () => config().onUnsavedCode!(code("b.py")));
    await act(async () => saved("/w/a.py"));
    expect(q("unsaved-code-bar")!.textContent).toContain("b.py is not saved.");
    expect(has("unsaved-code-save")).toBe(true);
  });

  it("copies a quick reply when its note is clicked", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    await render({ conversation: chat(1) });
    await fire("quick-prompt-completed", { reply: "42", error: null });
    await click(q("quick-prompt-toast"));
    expect(writeText).toHaveBeenCalledWith("42");
    expect(has("quick-prompt-toast")).toBe(false);
    await fire("quick-prompt-completed", { reply: "", error: "no model" });
    expect(q("quick-prompt-toast")!.textContent).toContain("no model");
    await press(q("quick-prompt-toast")!, "Enter");
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(has("quick-prompt-toast")).toBe(false);
  });
});

describe("coming back to the chat from another page", () => {
  it("shows messages saved to it meanwhile, but not during a run", async () => {
    h.api.listMessages = vi.fn(async () => [said(1, "user", "one")]);
    await render({ conversation: chat(1) });
    await render({ active: false });
    h.api.listMessages.mockResolvedValue([
      said(1, "user", "one"),
      said(2, "assistant", "from a flow"),
    ]);
    await act(async () => config().setAgentStatus("thinking"));
    await render({ active: true });
    expect(box.textContent).not.toContain("from a flow");
    await render({ active: false });
    await act(async () => config().setAgentStatus("idle"));
    await render({ active: true });
    expect(box.textContent).toContain("from a flow");
  });
});

describe("the tool-call history", () => {
  it("opens from the toolbar and closes with Escape", async () => {
    h.api.listMessages = vi.fn(async () => [said(1, "user", "one")]);
    await render({ conversation: chat(1) });
    await click(button("History"));
    const panel = () => box.querySelector('[role="dialog"]');
    await until(() => !!panel());
    await press(document.body, "Escape");
    expect(panel()).toBeNull();
  });
});

describe("opening a file the model named", () => {
  it("asks first, with the real path", async () => {
    h.api.agentWorkspaceStatus = vi.fn(async () => ({ workspace_root: "/w" }));
    h.api.agentResolveOpenTarget = vi.fn(async () => ({
      path: "/w/a.ts",
      redirected: false,
    }));
    await render({ conversation: chat(1) });
    const chip = document.createElement("a");
    chip.className = "citation-chip";
    chip.setAttribute("data-path", "a.ts");
    q("chat-window")!.appendChild(chip);
    await click(chip);
    chip.remove();
    await until(() => box.textContent!.includes("/w/a.ts"));
    expect(h.api.agentOpenPathInEditor).toBeUndefined();
    await click(
      [...box.querySelectorAll("button")].find((b) => b.textContent === "Open"),
    );
    expect(h.api.agentOpenPathInEditor).toHaveBeenCalledWith(
      "/w/a.ts",
      undefined,
    );
  });
});
