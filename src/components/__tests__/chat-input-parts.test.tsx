import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ServerStatus } from "../../types";

const m = vi.hoisted(() => ({
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
  start: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    m.handlers.set(name, fn);
    return () => m.handlers.delete(name);
  },
}));
vi.mock("../../lib/tauri-api", () => ({
  api: new Proxy(
    { dictationStart: m.start, dictationStop: m.stop } as Record<
      string,
      unknown
    >,
    { get: (t, k: string) => t[k] ?? (async () => undefined) },
  ),
}));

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

import { ChatInput } from "../ChatInput";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const seeing = {
  running: true,
  backend: "mlx",
  model: "llava-7b",
} as ServerStatus;

let root: Root;
let box: HTMLElement;
const onSend = vi.fn<Parameters<typeof ChatInput>[0]["onSend"]>();
type Props = Partial<Parameters<typeof ChatInput>[0]>;
const render = (props: Props = {}) =>
  act(async () => root.render(<ChatInput onSend={onSend} {...props} />));
const renderSeeing = () =>
  render({ currentModel: seeing.model, status: seeing });
const q = <T extends HTMLElement = HTMLElement>(id: string) =>
  box.querySelector<T>(`[data-testid="${id}"]`);
const area = () => q<HTMLTextAreaElement>("chat-input")!;
const mic = () => box.querySelector<HTMLElement>(".mic-btn[aria-pressed]")!;
const click = (el: HTMLElement | null) => act(async () => el!.click());
const type = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(area(), text);
    area().setSelectionRange(text.length, text.length);
    area().dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (key: string, more: KeyboardEventInit = {}) =>
  act(async () => {
    area().dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...more }),
    );
  });
/** Long enough for the 0 ms timers that move the caret. */
const settle = () => act(async () => new Promise((r) => setTimeout(r, 5)));
const prefill = async (detail: object) => {
  await act(async () => {
    window.dispatchEvent(new CustomEvent("chat-input:prefill", { detail }));
  });
  await settle();
};
const drop = (files: unknown[]) =>
  act(async () => {
    const e = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { files } });
    box.querySelector(".chat-input")!.dispatchEvent(e);
    await new Promise((r) => setTimeout(r, 5));
  });
const paste = (files: File[]) =>
  act(async () => {
    const e = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", {
      value: {
        items: files.map((f) => ({
          kind: "file",
          type: f.type,
          getAsFile: () => f,
        })),
      },
    });
    area().dispatchEvent(e);
    await new Promise((r) => setTimeout(r, 20));
  });
const picture = (name: string) =>
  new File(["pixels"], name, { type: "image/png" });
const textFile = (name: string, content: string, size = content.length) => ({
  name,
  type: "text/plain",
  size,
  text: async () => content,
});

beforeEach(() => {
  store.clear();
  onSend.mockReset();
  m.start.mockReset().mockResolvedValue(undefined);
  m.stop.mockReset().mockResolvedValue(undefined);
  // Pictures are decoded and drawn by the browser, which jsdom is not.
  vi.stubGlobal(
    "Image",
    class {
      naturalWidth = 40;
      naturalHeight = 20;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_: string) {
        queueMicrotask(() => this.onload?.());
      }
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: () => {},
  } as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
    "data:image/png;base64,AAAA",
  );
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  m.handlers.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("text put in the message box by the app", () => {
  it("replaces the draft and takes the focus, without sending", async () => {
    await render();
    await type("draft");
    await prefill({ text: "What is in this folder?" });
    expect(area().value).toBe("What is in this folder?");
    expect(document.activeElement).toBe(area());
    expect(area().selectionStart).toBe(area().value.length);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("goes under the draft when it is to be added", async () => {
    await render();
    await type("draft");
    await prefill({ text: "more", append: true });
    expect(area().value).toBe("draft\n\nmore");
    await type("");
    await prefill({ text: "more", append: true });
    expect(area().value).toBe("more");
  });
});

describe("a message that could not be sent", () => {
  it("comes back, unless something new was typed", async () => {
    let answer!: (ok: boolean) => void;
    onSend.mockImplementation(() => new Promise((r) => (answer = r)));
    await render();
    await type("first");
    await press("Enter");
    expect(area().value).toBe("");
    await act(async () => answer(false));
    expect(area().value).toBe("first");
    await press("Enter");
    await type("second");
    await act(async () => answer(false));
    expect(area().value).toBe("second");
  });
});

describe("the keyboard in the message box", () => {
  it("does not send with Shift+Enter or while a word is composed", async () => {
    await render();
    await type("hi");
    await press("Enter", { shiftKey: true });
    await press("Enter", { isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("moves through the prompts and takes one with Tab", async () => {
    await render();
    await type("/");
    const active = () =>
      box.querySelector('[role="option"][aria-selected="true"]')!;
    const all = [...box.querySelectorAll('[role="option"]')];
    expect(active()).toBe(all[0]);
    await press("ArrowUp");
    expect(active()).toBe(all[all.length - 1]);
    await press("ArrowDown");
    await press("ArrowDown");
    expect(active()).toBe(all[1]);
    await press("Tab");
    await settle();
    expect(q("prompt-autocomplete")).toBeNull();
    expect(area().value.length).toBeGreaterThan(1);
    expect(document.activeElement).toBe(area());
    expect(onSend).not.toHaveBeenCalled();
  });

  it("puts a clicked prompt between the text around it", async () => {
    await render();
    await type("Please /summ");
    await act(async () => {
      box
        .querySelector('[role="option"]')!
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(area().value).toMatch(/^Please Summarize the conversation/);
  });
});

describe("pictures", () => {
  it("are added by pasting, can be removed and go with the message", async () => {
    await renderSeeing();
    await paste([picture("a.png"), picture("b.png")]);
    expect(box.querySelectorAll('[data-testid="image-chip"]')).toHaveLength(2);
    await click(box.querySelector('[aria-label="Remove image"]'));
    await click(q("send-btn"));
    expect(onSend).toHaveBeenCalledWith("", [
      { base64: "AAAA", mime: "image/png", filename: "b.png", size_bytes: 3 },
    ]);
    expect(q("image-chips")).toBeNull();
  });

  it("are limited in number, and the rest is named", async () => {
    await renderSeeing();
    await paste(Array.from({ length: 6 }, (_, i) => picture(`${i}.png`)));
    const kept = box.querySelectorAll('[data-testid="image-chip"]').length;
    expect(kept).toBeLessThan(6);
    expect(q("drop-msg")!.textContent).toContain(`${6 - kept} left out`);
    expect(q<HTMLButtonElement>("attach-image-btn")!.disabled).toBe(true);
  });

  it("are refused, with the reason, by a model that cannot see", async () => {
    await render({
      currentModel: "plain-7b",
      status: { ...seeing, model: "plain-7b" },
    });
    await paste([picture("a.png")]);
    expect(q("image-chips")).toBeNull();
    expect(q("drop-msg")!.textContent).toContain("can't see pictures");
  });
});

describe("dropped files", () => {
  it("are added as text, up to a size, and only when they are text", async () => {
    await render();
    await type("Look: ");
    await drop([
      textFile("a.txt", "alpha"),
      textFile("big.txt", "x", 2_000_000),
      textFile("b.bin", "\u0000"),
    ]);
    expect(area().value).toMatch(/^Look: /);
    expect(area().value).toContain("alpha");
    expect(area().value).toContain("big.txt");
    expect(q("drop-msg")!.textContent).toContain(
      "b.bin: only text files and pictures can be attached",
    );
  });
});

describe("the prompt library", () => {
  it("opens and closes from its button", async () => {
    await render();
    await click(q("open-prompt-library"));
    const dialog = () => document.querySelector('[role="dialog"]');
    for (let i = 0; i < 200 && !dialog(); i++) await settle();
    expect(dialog()).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(dialog()).toBeNull();
  });
});

describe("dictation", () => {
  it("ends with a send and leaves the box empty", async () => {
    await render();
    await click(mic());
    const late = m.handlers.get("dictation-partial")!;
    await act(async () => late({ payload: "hello there" }));
    await click(q("send-btn"));
    expect(onSend).toHaveBeenCalledWith("hello there", undefined);
    expect(m.stop).toHaveBeenCalled();
    expect(mic().getAttribute("aria-pressed")).toBe("false");
    await act(async () => late({ payload: "hello there you" }));
    expect(area().value).toBe("");
  });

  it("starts in a development build, where effects run twice", async () => {
    await act(async () =>
      root.render(
        <StrictMode>
          <ChatInput onSend={onSend} />
        </StrictMode>,
      ),
    );
    await click(mic());
    expect(mic().getAttribute("aria-pressed")).toBe("true");
  });

  it("explains a missing permission", async () => {
    m.start.mockRejectedValue(new Error("mic-denied"));
    await render();
    await click(mic());
    expect(box.textContent).toContain("Microphone permission denied");
  });

  it("ends when the box is removed", async () => {
    await render();
    await click(mic());
    m.stop.mockClear();
    await act(async () => root.render(null));
    expect(m.stop).toHaveBeenCalledTimes(1);
  });

  it("uses the browser's own recognition outside the app", async () => {
    m.start.mockRejectedValue(new Error("no __TAURI_INTERNALS__"));
    const made: {
      onresult?: (e: unknown) => void;
      onend?: () => void;
      stop: ReturnType<typeof vi.fn>;
    }[] = [];
    vi.stubGlobal(
      "webkitSpeechRecognition",
      class {
        start = vi.fn();
        stop = vi.fn();
        constructor() {
          made.push(this);
        }
      },
    );
    await render();
    await type("Note:");
    await click(mic());
    await act(async () =>
      made[0].onresult!({ results: [[{ transcript: " buy milk " }]] }),
    );
    expect(area().value).toBe("Note: buy milk");
    await click(mic());
    expect(made[0].stop).toHaveBeenCalled();
    await act(async () => made[0].onend!());
    expect(mic().getAttribute("aria-pressed")).toBe("false");
  });
});
