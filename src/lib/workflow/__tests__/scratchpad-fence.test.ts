import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  runs: vi.fn(async () => [] as unknown[]),
}));
vi.mock("../../tauri-api", () => ({
  api: { workflowRunsList: h.runs },
}));

import { REGISTRY_BY_NAME } from "../../agent-loop/tool-registry";
import {
  __resetForTests,
  beginRun,
  getEntry,
  setEntry,
} from "../scratchpad";

async function call(tool: string, args: Record<string, unknown> = {}) {
  const d = REGISTRY_BY_NAME.get(tool);
  const run = d?.handler.kind === "client" ? d.handler.run : undefined;
  if (!run) throw new Error(`${tool} is not a client tool`);
  return JSON.parse(await run(args, {} as never));
}

afterEach(() => __resetForTests());

describe("text one card stores reaches the next as data", () => {
  it("fences strings and structured values read back with workflow_get", async () => {
    beginRun(1);
    setEntry("note", "A note from an earlier card");
    setEntry("plan", { steps: ["a", "b"] });
    setEntry("count", 3);

    const note = await call("workflow_get", { key: "note" });
    expect(note.ok).toBe(true);
    expect(note.value).toMatch(
      /^<untrusted-data source="workflow-scratchpad">\nA note from an earlier card/,
    );
    const plan = await call("workflow_get", { key: "plan" });
    expect(plan.value).toContain('{"steps":["a","b"]}');
    expect(plan.value).toContain("<untrusted-data");
    // Numbers carry no text; the runner's own reads see the raw value.
    expect((await call("workflow_get", { key: "count" })).value).toBe(3);
    expect(getEntry("note").value).toBe("A note from an earlier card");
  });

  it("fences key names and a prior run's output", async () => {
    beginRun(7);
    setEntry("second key", 1);
    const keys = await call("workflow_keys");
    expect(keys.keys).toMatch(/<untrusted-data[^>]*>\nsecond key\n<\/untrusted-data>/);

    h.runs.mockResolvedValueOnce([
      {
        id: 5,
        status: "ok",
        created_at: 0,
        results_json: JSON.stringify({
          cards: [{ cardId: "c1", status: "ok", output: "earlier output" }],
        }),
      },
    ]);
    const prior = await call("workflow_get_prior_run", { card_id: "c1" });
    expect(h.runs).toHaveBeenCalledWith(7);
    expect(prior.ok).toBe(true);
    expect(prior.output).toMatch(
      /^<untrusted-data source="workflow-prior-run">\nearlier output\n<\/untrusted-data>$/,
    );
  });

  it("still reports a missing key plainly", async () => {
    beginRun(1);
    expect(await call("workflow_get", { key: "nope" })).toMatchObject({
      ok: false,
      kind: "missing_key",
    });
  });
});
