/** Streamed text is drawn by the page it belongs to; the shell sits still. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import {
  click,
  id,
  mountApp,
  resetApp,
  settle,
  unmountApp,
} from "./app-harness";
import { h } from "./app-stand-ins";
import { useRoundtableRun } from "../../lib/roundtable/run-context";
import {
  useWorkflowRunCards,
  useWorkflowRunControl,
} from "../../lib/workflow/run-context";

const run = vi.hoisted(() => ({
  chat: null as unknown as { setStreaming: (v: string | undefined) => void },
  say: (_: string) => {},
  finish: () => {},
}));

vi.mock("../../hooks/useChatSend", () => ({
  useChatSend: (config: typeof run.chat) => {
    run.chat = config;
    return {
      send: vi.fn(),
      resend: vi.fn(),
      resumeRun: vi.fn(),
      abort: vi.fn(),
      injectSteering: () => false,
      canSend: () => true,
      liveReply: () => undefined,
    };
  },
}));
vi.mock("../../lib/workflow/runner", () => ({
  runWorkflow: (
    _graph: unknown,
    hooks: { onCardOutput: (id: string, t: string) => void },
  ) =>
    new Promise((r) => {
      run.say = (t) => hooks.onCardOutput("a", t);
      run.finish = () => r({ status: "ok", cards: [] });
    }),
}));
vi.mock("../../lib/roundtable/engine", async (orig) => ({
  ...(await orig<object>()),
  runRoundtable: (
    _config: unknown,
    hooks: {
      onTurnStart: (t: object) => void;
      onTurnDelta: (id: string, t: string) => void;
    },
  ) =>
    new Promise((r) => {
      hooks.onTurnStart({ id: "t", text: "" });
      run.say = (t) => hooks.onTurnDelta("t", t);
      run.finish = () => r({ reason: "rounds", totals: {} });
    }),
}));

h.realChat = true;
beforeEach(resetApp);
afterEach(unmountApp);

/** Everything the shell draws itself: header, sidebar and pages. */
const shell = () => ({ ...h.draws });
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });

it("does not draw again while a chat reply streams", async () => {
  await mountApp();
  await click(id("view-tab-knowledge"));
  await click(id("view-tab-chat"));
  await act(async () => run.chat.setStreaming("The"));
  await settle();
  const before = shell();
  expect(before).toMatchObject({
    brand: expect.any(Number),
    picker: expect.any(Number),
    knowledge: expect.any(Number),
  });
  for (const text of ["The sea", "The sea is", "The sea is blue"]) {
    await act(async () => run.chat.setStreaming(text));
    await flush();
  }
  expect(document.body.textContent).toContain("The sea is blue");
  expect(shell()).toEqual(before);
});

it("does not draw again while a flow card streams", async () => {
  h.extra.workflows = function Panel() {
    const { start } = useWorkflowRunControl();
    const { cardStates } = useWorkflowRunCards();
    return (
      <button
        data-testid="go"
        onClick={() =>
          start({
            workflowId: 1,
            graph: { cards: [], edges: [] } as never,
            opts: {} as never,
          })
        }
      >
        {cardStates.a?.output}
      </button>
    );
  };
  await mountApp();
  await click(id("view-tab-workflows"));
  await click(id("go"));
  await vi.waitFor(() => {
    run.say("One");
    expect(id("view-tab-workflows")!.querySelector(".view-nav-dot")).not.toBeNull();
  });
  await flush();
  const before = shell();
  for (const t of [" two", " three"]) {
    run.say(t);
    await flush();
  }
  expect(id("go")!.textContent).toContain("One two three");
  expect({ ...shell(), workflows: 0 }).toEqual({ ...before, workflows: 0 });
  await act(async () => run.finish());
});

it("does not draw again while the table talks", async () => {
  h.extra.roundtable = function Panel() {
    const { start, turns } = useRoundtableRun();
    return (
      <button
        data-testid="go"
        onClick={() =>
          start({ seats: [], stop: { maxRounds: 1 } } as never, {} as never)
        }
      >
        {turns.map((t) => t.text).join("")}
      </button>
    );
  };
  await mountApp();
  await click(id("view-tab-roundtable"));
  await click(id("go"));
  const dot = () =>
    id("view-tab-roundtable")!.querySelector(".view-nav-dot");
  expect(dot()).not.toBeNull();
  const before = shell();
  for (const t of ["One", " two"]) {
    run.say(t);
    await flush();
  }
  expect(id("go")!.textContent).toBe("One two");
  expect({ ...shell(), roundtable: 0 }).toEqual({ ...before, roundtable: 0 });
  await act(async () => run.finish());
  await settle();
  expect(dot()).toBeNull();
});
