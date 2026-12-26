import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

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
  api: { dictationStart: m.start, dictationStop: m.stop },
}));

import { ChatInput } from "../ChatInput";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let box: HTMLElement;
const area = () => box.querySelector("textarea") as HTMLTextAreaElement;
const hear = (text: string) =>
  act(async () => m.handlers.get("dictation-partial")!({ payload: text }));
const type = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      area(),
      text,
    );
    area().dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(async () => {
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  await act(async () => root.render(<ChatInput onSend={() => {}} />));
  await act(async () =>
    (box.querySelector('[aria-label="Start dictation"]') as HTMLElement).click(),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  m.handlers.clear();
});

describe("dictation in the message box", () => {
  it("adds what is said after typed text", async () => {
    await hear("the weather");
    await hear("The weather is sunny");
    expect(area().value).toBe("The weather is sunny");
  });

  it("keeps an edit made while talking, without repeating words", async () => {
    await hear("the weather is sunny");
    await type("The weather is great!");
    await hear("the weather is sunny my green");
    expect(area().value).toBe("The weather is great! my green");
    await hear("the weather is sunny my green frog");
    expect(area().value).toBe("The weather is great! my green frog");
    // Clearing the box while talking starts from nothing.
    await type("");
    await hear("the weather is sunny my green frog swims");
    expect(area().value).toBe("swims");
  });
});

describe("dictation that is still starting", () => {
  let release: () => void;
  const mic = () => box.querySelector(".mic-btn[aria-pressed]") as HTMLElement;

  beforeEach(async () => {
    // Stop the dictation the outer setup began, then hold the next start.
    await act(async () => m.handlers.get("dictation-end")!({ payload: null }));
    m.start.mockClear();
    m.stop.mockClear();
    m.start.mockImplementationOnce(
      () => new Promise<void>((r) => (release = () => r())),
    );
    await act(async () => mic().click());
  });

  it("starts one session however often the button is clicked", async () => {
    await act(async () => mic().click());
    await act(async () => release());
    expect(m.start).toHaveBeenCalledTimes(1);
  });

  it("keeps what was typed during the start", async () => {
    await type("typed meanwhile");
    await act(async () => release());
    await hear("hello");
    expect(area().value).toBe("typed meanwhile hello");
  });

  it("stops a session that comes up after the chat was left", async () => {
    await act(async () =>
      root.render(<ChatInput onSend={() => {}} active={false} />),
    );
    await act(async () => release());
    expect(m.stop).toHaveBeenCalled();
    expect(mic().getAttribute("aria-pressed")).toBe("false");
  });
});
