import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Conversation, ServerStatus } from "../../types";

const h = vi.hoisted(() => ({
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
  send: vi.fn(async (_text: string) => {}),
  live: new Map<number | undefined, string>(),
  config: null as unknown as {
    setErr: (v: string | null) => void;
    setStreaming: (v: string | undefined) => void;
    setAgentStatus: (v: "idle" | "thinking") => void;
    ensureConversation: () => Promise<Conversation>;
  },
}));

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
  listen: async () => () => {},
  emit: async () => {},
}));
vi.mock("../../hooks/useChatSend", () => ({
  useChatSend: (config: typeof h.config) => {
    h.config = config;
    return {
      send: h.send,
      resend: vi.fn(),
      resumeRun: vi.fn(),
      abort: vi.fn(),
      injectSteering: () => false,
      canSend: () => true,
      liveReply: (id: number | undefined) => h.live.get(id),
    };
  },
}));
vi.mock("../../contexts/SettingsContext", () => {
  const get = async () => ({});
  const set = async () => ({});
  return {
    useSettingsGetter: () => get,
    useUpdateSettings: () => set,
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

const running = {
  running: true,
  backend: "mlx",
  model: "m",
} as ServerStatus;
const chat = (id: number): Conversation => ({
  id,
  title: `c${id}`,
  model: null,
  created_at: 0,
});

let root: Root;
let box: HTMLDivElement;
type Props = Partial<Parameters<typeof ChatWindow>[0]>;
const render = (props: Props) =>
  act(async () =>
    root.render(
      <ChatWindow
        status={running}
        conversation={null}
        onConversationCreated={() => {}}
        onMemoriesChanged={() => {}}
        {...props}
      />,
    ),
  );
const has = (id: string) => !!box.querySelector(`[data-testid="${id}"]`);
/** The Params panel is loaded when it is first opened. */
const openParams = async () => {
  await act(async () =>
    (box.querySelector('[data-testid="params-toggle"]') as HTMLElement).click(),
  );
  for (let i = 0; i < 200 && !has("param-system-prompt"); i++) {
    await act(async () => new Promise((r) => setTimeout(r, 10)));
  }
};
const typeAndSend = async (text: string) => {
  const ta = box.querySelector(
    '[data-testid="chat-input"]',
  ) as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(ta, text);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    (box.querySelector('[data-testid="send-btn"]') as HTMLElement).click();
  });
  return ta;
};

beforeEach(() => {
  h.api = {
    listMessages: vi.fn(async () => []),
    createConversation: vi.fn(async () => 7),
  };
  h.send.mockClear();
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

describe("ChatWindow across chat switches", () => {
  it("drops the old chat's reply bubble, Stop button and error bar", async () => {
    await render({ conversation: chat(1) });
    await act(async () => {
      h.config.setStreaming("partial");
      h.config.setErr("The model stopped responding. Send again to retry.");
    });
    expect(has("stop-btn")).toBe(true);
    await render({ conversation: chat(2) });
    expect(has("stop-btn")).toBe(false);
    expect(box.textContent).not.toContain("stopped responding");
  });

  it("shows a reply that is still streaming when its chat is opened again", async () => {
    h.live.set(1, "partial");
    await render({ conversation: chat(2) });
    expect(has("stop-btn")).toBe(false);
    await render({ conversation: chat(1) });
    h.live.clear();
    expect(has("stop-btn")).toBe(true);
  });

  it("keeps them when the switch is to the chat the send just created", async () => {
    await render({});
    let made!: Conversation;
    await act(async () => {
      made = await h.config.ensureConversation();
      h.config.setStreaming("partial");
    });
    await render({ conversation: made });
    expect(has("stop-btn")).toBe(true);
  });

  it("saves Params set before the chat existed onto it", async () => {
    const created = vi.fn();
    await render({ onConversationCreated: created });
    await openParams();
    const prompt = box.querySelector(
      '[data-testid="param-system-prompt"]',
    ) as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(prompt, "Be brief.");
      prompt.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      (
        box.querySelector('[data-testid="params-apply"]') as HTMLElement
      ).click(),
    );
    await act(async () => {
      await h.config.ensureConversation();
    });
    expect(h.api.updateConversationParams).toHaveBeenCalledWith(
      7,
      expect.stringContaining("Be brief."),
    );
    expect(created.mock.calls[0][0].params).toContain("Be brief.");
  });

  it("shows the saved Params again after switching away and back", async () => {
    const first = chat(1);
    await render({ conversation: first });
    const prompt = () =>
      box.querySelector(
        '[data-testid="param-system-prompt"]',
      ) as HTMLTextAreaElement;
    await openParams();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(prompt(), "Be brief.");
      prompt().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      (
        box.querySelector('[data-testid="params-apply"]') as HTMLElement
      ).click(),
    );
    await render({ conversation: chat(2) });
    await render({ conversation: first });
    if (!prompt()) await openParams();
    expect(prompt().value).toBe("Be brief.");
  });

  it("does not send into another chat opened while the model warmed up", async () => {
    let ready!: (ok: boolean) => void;
    const ensureModel = () => new Promise<boolean>((r) => (ready = r));
    const cold = { running: false } as ServerStatus;
    await render({ conversation: chat(1), status: cold, ensureModel });
    const ta = await typeAndSend("for chat one");
    await render({ conversation: chat(2), status: running, ensureModel });
    await act(async () => ready(true));
    expect(h.send).not.toHaveBeenCalled();
    expect(ta.value).toBe("for chat one");
  });

  it("puts the message back when the send reports it was not saved", async () => {
    h.send.mockResolvedValueOnce(false as unknown as void);
    await render({ conversation: chat(1) });
    const ta = await typeAndSend("too big");
    expect(ta.value).toBe("too big");
  });

  it("withdraws the resume offer once the offered run has finished", async () => {
    h.api.agentRunLatestCheckpoint = vi
      .fn()
      .mockResolvedValueOnce({ run_id: "r", turns: [], updated_at: 0 })
      .mockResolvedValue(null);
    await render({ conversation: chat(1) });
    await act(async () => h.config.setAgentStatus("thinking"));
    await act(async () => h.config.setAgentStatus("idle"));
    expect(has("resume-banner")).toBe(false);
    expect(h.api.agentRunLatestCheckpoint).toHaveBeenCalledTimes(2);
  });
});
