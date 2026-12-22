import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WorkflowRunRecord } from "../../../lib/tauri-api";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { RunHistoryRow } from "../RunHistoryRow";
import { ContinueDialog } from "../ContinueDialog";

const ch = (...cps: number[]) => String.fromCodePoint(...cps);
const [RLO, ZWSP] = [ch(0x202e), ch(0x200b)];
const HIDDEN = /[\u200B\u202A-\u202E\u2066-\u2069]/;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const labels = (el: ParentNode) =>
  [...el.querySelectorAll('[data-testid="hidden-char"]')].map((m) => m.textContent);

function record(cards: Array<{ name: string; output: string; error?: string }>): WorkflowRunRecord {
  return {
    id: 5,
    workflow_id: 1,
    started_at: 1_700_000_000,
    status: "failed",
    results_json: JSON.stringify({
      status: "failed",
      cards: cards.map((c, i) => ({ cardId: `c${i}`, status: c.error ? "error" : "ok", ...c })),
    }),
  };
}

describe("Flow run history", () => {
  const run = record([
    { name: `Writer${ZWSP}`, output: `run ${RLO}hs.x`, error: `bad ${RLO}gnirts` },
  ]);

  it("shows hidden characters in the preview as marks", () => {
    act(() => root.render(<RunHistoryRow run={run} expanded={false} onToggle={() => {}} />));
    const preview = host.querySelector(".wf-run-history-preview")!;
    expect(labels(preview)).toEqual(["⟦RLO⟧"]);
    expect(HIDDEN.test(host.textContent ?? "")).toBe(false);
  });

  it("shows hidden characters in each card's name, output and error as marks", () => {
    act(() => root.render(<RunHistoryRow run={run} expanded onToggle={() => {}} />));
    expect(labels(host.querySelector(".wf-run-history-card-name")!)).toEqual(["⟦ZWSP⟧"]);
    expect(labels(host.querySelector(".wf-run-history-card-output")!)).toEqual(["⟦RLO⟧"]);
    expect(labels(host.querySelector(".wf-run-error")!)).toEqual(["⟦RLO⟧"]);
    expect(HIDDEN.test(host.textContent ?? "")).toBe(false);
  });

  it("shows ordinary output as it is", () => {
    const plain = record([{ name: "Writer", output: "all done" }]);
    act(() => root.render(<RunHistoryRow run={plain} expanded onToggle={() => {}} />));
    expect(host.querySelector(".wf-run-history-card-output")!.textContent).toBe("all done");
    expect(host.querySelector('[data-testid="hidden-char"]')).toBeNull();
  });
});

describe("the question a paused Flow asks", () => {
  it("shows hidden characters in what the card reported as marks", () => {
    act(() =>
      root.render(
        <ContinueDialog
          cardName="Scout"
          question="Continue?"
          report={`Only touched ${RLO}txt.sdrow`}
          onAnswer={vi.fn()}
        />,
      ),
    );
    const dialog = document.querySelector('[data-testid="flow-continue-dialog"]')!;
    expect(labels(dialog)).toEqual(["⟦RLO⟧"]);
    expect(HIDDEN.test(dialog.textContent ?? "")).toBe(false);
  });

  it("shows an ordinary report as it is", () => {
    act(() =>
      root.render(
        <ContinueDialog cardName="Scout" question="Continue?" report="Only touched notes.txt" onAnswer={vi.fn()} />,
      ),
    );
    const dialog = document.querySelector('[data-testid="flow-continue-dialog"]')!;
    expect(dialog.textContent).toContain("Only touched notes.txt");
    expect(dialog.querySelector('[data-testid="hidden-char"]')).toBeNull();
  });
});
