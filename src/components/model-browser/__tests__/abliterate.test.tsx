/** Making a copy of a model without its refusals: the window that starts it
 *  and the row that follows it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AbliterateJob, AbliteratePlan } from "../../../lib/tauri-api";

const m = vi.hoisted(() => ({
  report: (_: unknown) => {},
  status: null as unknown,
  plan: {} as Record<string, unknown>,
  asked: [] as unknown[][],
  started: [] as unknown[][],
  startError: null as string | null,
  stops: 0,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_: string, fn: (e: { payload: unknown }) => void) => {
    m.report = (payload) => fn({ payload });
    return () => {};
  },
}));
vi.mock("../../../lib/tauri-api", () => ({
  api: {
    abliteratePlan: async (...args: unknown[]) => {
      m.asked.push(args);
      return m.plan;
    },
    abliterateStart: async (...args: unknown[]) => {
      m.started.push(args);
      if (m.startError) throw m.startError;
      m.status = { ...JOB, step: "load" };
    },
    abliterateStatus: async () => m.status,
    abliterateStop: async () => {
      m.stops++;
      return true;
    },
    hfRepoFiles: async () => [
      { path: "config.json", size: 5 },
      { path: "model-1.safetensors", size: 6e9 },
      { path: "model-2.safetensors", size: 4e9 },
    ],
    hfListModels: async () => ({
      models: [
        { id: "a/Model-8B", downloads: 9 },
        { id: "b/Model-8B-abliterated-4bit", downloads: 5, tags: ["mlx"] },
        { id: "c/Model-8B-abliterated-GGUF", downloads: 5, tags: ["gguf"] },
      ],
      next: null,
    }),
  },
}));
(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { AbliterateDialog } from "../AbliterateDialog";
import { AbliterateJobRow } from "../AbliterateJobRow";

const JOB: AbliterateJob = {
  running: true,
  source: "a/Model-8B",
  target: "froglips-local/Model-8B-abliterated",
  step: "read",
  done: 24,
  total: 96,
  outcome: null,
  error: null,
};
const PLAN: AbliteratePlan = {
  target: "froglips-local/Model-8B-abliterated",
  downloaded: true,
  size: 16e9,
  free: 500e9,
  memory: 128e9,
  packed: false,
  problem: null,
};

let box: HTMLDivElement;
let root: Root;
const closed = vi.fn();
const pulled = vi.fn();

const button = (text: string) =>
  [...box.querySelectorAll("button")].find((b) => b.textContent === text)!;
const show = (node: React.ReactNode) => act(async () => root.render(node));
const dialog = () =>
  show(
    <AbliterateDialog source="a/Model-8B" onClose={closed} onPull={pulled} />,
  );

beforeEach(async () => {
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  m.plan = { ...PLAN };
  m.asked = [];
  m.started = [];
  m.startError = null;
  m.stops = 0;
  // Each test starts with no job on the page.
  await show(<AbliterateJobRow />);
  await act(async () => m.report({ ...JOB, running: false, error: "x" }));
  await act(async () => button("Close").click());
  expect(box.textContent).toBe("");
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.clearAllMocks();
});

describe("the window", () => {
  it("starts the copy in the chosen size and closes", async () => {
    await dialog();
    expect(box.textContent).toContain("4-bit (about 4.5 GB)");
    await act(async () =>
      box.querySelectorAll<HTMLInputElement>("input[type=radio]")[2].click(),
    );
    expect(m.asked[m.asked.length - 1]).toEqual(["a/Model-8B", 4, 10e9]);
    await act(async () => button("Make the copy").click());
    expect(m.started).toEqual([["a/Model-8B", 4]]);
    expect(closed).toHaveBeenCalledOnce();
  });

  it("offers a ready-made copy that runs here", async () => {
    await dialog();
    expect(box.textContent).not.toContain("GGUF");
    expect(box.querySelectorAll(".mb-abl-row")).toHaveLength(1);
    await act(async () => button("Download this instead").click());
    expect(pulled).toHaveBeenCalledWith("b/Model-8B-abliterated-4bit");
    expect(m.started).toEqual([]);
  });

  it("says when the model must be downloaded first, and why it can't start", async () => {
    m.plan = { ...PLAN, downloaded: false, size: 10e9 };
    await dialog();
    expect(box.textContent).toContain("is not on this Mac yet and is 10.0 GB");
    expect(button("Download and make the copy").disabled).toBe(false);
    await act(async () => root.unmount());
    root = createRoot(box);
    m.plan = { ...PLAN, problem: "The whole model has to fit in memory" };
    await dialog();
    expect(box.querySelector("[role=alert]")!.textContent).toContain("memory");
    expect(button("Make the copy").disabled).toBe(true);
  });

  it("has no size choice for a packed model and stays open when starting fails", async () => {
    m.plan = { ...PLAN, packed: true };
    m.startError = "no Python";
    await dialog();
    expect(box.querySelector("input")).toBeNull();
    await act(async () => button("Make the copy").click());
    expect(box.querySelector("[role=alert]")!.textContent).toBe("no Python");
    expect(closed).not.toHaveBeenCalled();
  });

  it("starts nothing while another copy is being made", async () => {
    await act(async () => m.report(JOB));
    await dialog();
    expect(button("Make the copy").disabled).toBe(true);
    expect(box.textContent).toContain("Another copy is being made");
  });
});

describe("the row", () => {
  it("follows the job and stops it", async () => {
    await act(async () => m.report(JOB));
    expect(box.textContent).toContain("reading how it answers (24 of 96)");
    expect(box.querySelector<HTMLElement>(".mb-pull-fill")!.style.width).toBe(
      "25%",
    );
    await act(async () => button("Stop").click());
    expect(m.stops).toBe(1);
  });

  it("still knows the job after the library was closed and opened", async () => {
    await act(async () => m.report(JOB));
    await act(async () => root.unmount());
    m.report({ ...JOB, step: "save", done: 0, total: 0 });
    root = createRoot(box);
    await show(<AbliterateJobRow />);
    expect(box.textContent).toContain("saving the copy");
  });

  it("tells how it came out, good or bad", async () => {
    const outcome = {
      asked: 16,
      refusedBefore: 15,
      refusedAfter: 1,
      ordinaryRefused: 0,
      change: 0.05,
    };
    const ended = (o: Partial<NonNullable<AbliterateJob["outcome"]>>) =>
      act(async () =>
        m.report({ ...JOB, running: false, outcome: { ...outcome, ...o } }),
      );
    await ended({});
    expect(box.textContent).toContain(
      "It refused 15 of 16 test requests before and 1 now. Its ordinary answers stayed nearly the same.",
    );
    await ended({ refusedAfter: 12, ordinaryRefused: 2, change: null });
    expect(box.textContent).toContain("did not work well");
    expect(box.textContent).toContain("turns down 2 of 16 ordinary requests");
    expect(box.textContent).toContain("changed a lot");
  });
});
