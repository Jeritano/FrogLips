import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

/*
 * A Table run belongs to the app, not the Table page: its result is handed over
 * when it ends even if that page is no longer there.
 */
const engine = vi.hoisted(() => ({ finish: () => {} }));
vi.mock("../engine", () => ({
  runRoundtable: vi.fn(
    (_cfg: unknown, hooks: { onTurnStart: (t: unknown) => void }) =>
      new Promise((resolve) => {
        hooks.onTurnStart({ id: "t1", speaker: "A", text: "hi", status: "done" });
        engine.finish = () =>
          resolve({
            reason: "max_rounds",
            totals: { turns: 1, tokensIn: 1, tokensOut: 1, usd: 0, usdPartial: false },
          });
      }),
  ),
}));
vi.mock("../../announce", () => ({ announce: () => {} }));

import { RoundtableRunProvider, useRoundtableRun } from "../run-context";
import type { RoundtableConfig } from "../types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

type Run = ReturnType<typeof useRoundtableRun>;
let run: Run;
function Page() {
  run = useRoundtableRun();
  return null;
}
const config = { topic: "tea", stop: { maxRounds: 1 } } as unknown as RoundtableConfig;

describe("RoundtableRunProvider", () => {
  it("hands over a finished run once, with its page gone", async () => {
    const render = (page: boolean) =>
      act(() => root!.render(<RoundtableRunProvider>{page && <Page />}</RoundtableRunProvider>));
    root = createRoot(document.createElement("div"));
    render(true);
    const onFinished = vi.fn();
    act(() => {
      expect(run.start(config, {} as never, onFinished)).toBe(true);
    });
    render(false);
    expect(onFinished).not.toHaveBeenCalled();
    await act(async () => engine.finish());
    expect(onFinished).toHaveBeenCalledOnce();
    expect(onFinished.mock.calls[0][0]).toMatchObject({
      config: { topic: "tea" },
      turns: [{ id: "t1" }],
      endReason: "max_rounds",
    });
    render(true);
    expect(onFinished).toHaveBeenCalledOnce();
  });
});
