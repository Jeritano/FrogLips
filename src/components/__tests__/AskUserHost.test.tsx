import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const m = vi.hoisted(() => {
  const waiting = new Map<string, { ok: (v: string) => void; no: (e: unknown) => void }>();
  return {
    waiting,
    ask: vi.fn(
      (id: string) =>
        new Promise<string>((ok, no) => {
          waiting.set(id, { ok, no });
        }),
    ),
    reply: vi.fn(async (id: string, answer: string) => {
      const w = waiting.get(id);
      if (!w) throw new Error("this question is no longer waiting for an answer");
      waiting.delete(id);
      w.ok(answer);
    }),
    cancel: vi.fn(async (id: string) => {
      waiting.get(id)?.no("ask_user_declined");
      waiting.delete(id);
    }),
  };
});

vi.mock("../../lib/tauri-api", () => ({
  api: {
    agentAskUser: m.ask,
    agentAskUserReply: m.reply,
    agentAskUserCancel: m.cancel,
  },
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { AskUserHost, QUESTION_ARM_MS } from "../AskUserHost";
import {
  MAX_QUESTIONS_PER_RUN,
  answerLooksSensitive,
  askUser,
  declineQuestion,
  pendingQuestions,
  takeQuestionSlot,
  type AskOutcome,
} from "../../lib/agent-loop/ask-user";

/** Let the answer travel through the mocked native side. */
async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<AskUserHost />));
});
afterEach(async () => {
  for (const p of pendingQuestions()) await declineQuestion(p.id).catch(() => undefined);
  await flush();
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  m.waiting.clear();
  m.ask.mockClear();
  m.reply.mockClear();
  m.cancel.mockClear();
});

const q = (sel: string) => document.querySelector(sel) as HTMLElement | null;
const send = () => q('[data-testid="ask-user-send"]') as HTMLButtonElement;

function type(text: string) {
  const ta = q('[data-testid="ask-user-input"]') as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(ta, text);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function ask(question: string, opts: Parameters<typeof askUser>[2] = {}) {
  let out: AskOutcome | null = null;
  act(() => {
    void askUser(question, null, opts).then((o) => (out = o));
  });
  return () => out;
}

describe("AskUserHost", () => {
  it("shows a fixed warning, the source and the question, with hidden characters named", () => {
    ask("Which branch\u200B?", { origin: { kind: "flow", label: "Nightly" } });
    expect(q('[data-testid="ask-user-modal"]')!.textContent).toContain(
      "Do not enter passwords, API keys or codes.",
    );
    expect(q('[data-testid="ask-user-origin"]')!.textContent).toContain('Flow card "Nightly"');
    expect(q('[data-testid="ask-user-question"]')!.textContent).toBe("Which branch⟦ZWSP⟧?");
    expect(m.ask).toHaveBeenCalledWith(expect.stringMatching(/^ask-[0-9a-f]{16}$/), "Which branch\u200B?", undefined);
  });

  it("sends nothing empty and nothing before the short delay", async () => {
    const result = ask("Name?");
    type("main");
    expect(send().disabled).toBe(true);
    act(() => vi.advanceTimersByTime(QUESTION_ARM_MS));
    type("   ");
    expect(send().disabled).toBe(true);
    type("main");
    await act(async () => send().click());
    await flush();
    expect(result()).toEqual({ kind: "answer", text: "main" });
    expect(q('[data-testid="ask-user-modal"]')).toBeNull();
  });

  it("asks once more before sending something that looks like a key", async () => {
    const result = ask("Value?");
    act(() => vi.advanceTimersByTime(QUESTION_ARM_MS));
    type("sk-abcdefghijklmnopqrstuvwxyz123456");
    await act(async () => send().click());
    expect(m.reply).not.toHaveBeenCalled();
    expect(q('[data-testid="ask-user-secret"]')).not.toBeNull();
    await act(async () => q('[data-testid="ask-user-send-anyway"]')!.click());
    await flush();
    expect(m.reply).toHaveBeenCalledTimes(1);
    expect(result()).toMatchObject({ kind: "answer" });
  });

  it("shows questions one at a time, oldest first", async () => {
    const first = ask("first?");
    const second = ask("second?");
    expect(q('[data-testid="ask-user-question"]')!.textContent).toBe("first?");
    expect(q('[data-testid="ask-user-origin"]')!.textContent).toContain("1 more waiting");
    await act(async () => q('[data-testid="ask-user-decline"]')!.click());
    await flush();
    expect(first()).toEqual({ kind: "declined" });
    expect(q('[data-testid="ask-user-question"]')!.textContent).toBe("second?");
    expect(second()).toBeNull();
  });

  it("closes when the run stops and tells the native side", async () => {
    const ctrl = new AbortController();
    const result = ask("still there?", { signal: ctrl.signal });
    await act(async () => ctrl.abort());
    await flush();
    expect(q('[data-testid="ask-user-modal"]')).toBeNull();
    expect(m.cancel).toHaveBeenCalledTimes(1);
    expect(result()).toEqual({ kind: "stopped" });
  });

  it("says so when an answer arrives after the question ended", async () => {
    ask("late?");
    act(() => vi.advanceTimersByTime(QUESTION_ARM_MS));
    m.waiting.clear();
    type("yes");
    await act(async () => send().click());
    await flush();
    expect(q('[data-testid="ask-user-failed"]')!.textContent).toContain("Nothing was sent");
  });
});

describe("ask_user limits", () => {
  it("flags keys, tokens and one-time codes but not ordinary answers", () => {
    for (const s of ["sk-abcdefghijklmnopqrstuvwx1234", "123 456", "ghp_" + "a1".repeat(18), "my password is hunter2"]) {
      expect(answerLooksSensitive(s), s).toBe(true);
    }
    for (const s of ["main", "use the staging database", "yes, 3 files", "src/components/App.tsx"]) {
      expect(answerLooksSensitive(s), s).toBe(false);
    }
  });

  it("caps the questions one run may ask", () => {
    const signal = new AbortController().signal;
    for (let i = 0; i < MAX_QUESTIONS_PER_RUN; i++) expect(takeQuestionSlot(signal)).toBe(true);
    expect(takeQuestionSlot(signal)).toBe(false);
    expect(takeQuestionSlot(new AbortController().signal)).toBe(true);
  });

  it("refuses an oversized hint before showing anything", async () => {
    await expect(askUser("q?", "h".repeat(513))).rejects.toThrow(/hint too long/);
    expect(m.ask).not.toHaveBeenCalled();
  });
});
