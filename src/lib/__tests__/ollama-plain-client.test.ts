import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../inference-gate", () => ({
  admitOllamaCloudChat: vi.fn(async () => undefined),
}));

import { streamOllamaPlain } from "../ollama-plain-client";

function reply(frames: object[]) {
  const body = frames.map((f) => `${JSON.stringify(f)}\n`).join("");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
}

async function collect(): Promise<string> {
  let out = "";
  for await (const c of streamOllamaPlain("h", 1, "m", [])) out += c.delta;
  return out;
}

afterEach(() => vi.unstubAllGlobals());

describe("streamOllamaPlain", () => {
  it("shows thinking in a think span", async () => {
    reply([
      { message: { thinking: "hm " } },
      { message: { thinking: "ok" } },
      { message: { content: "yes" } },
      { done: true },
    ]);
    expect(await collect()).toBe("<think>hm ok</think>\n\nyes");
  });

  it("closes the span when the reply ends while thinking", async () => {
    reply([{ message: { thinking: "hm" } }, { done: true }]);
    expect(await collect()).toBe("<think>hm</think>");
  });

  it("fails on an error sent mid-stream", async () => {
    reply([{ message: { content: "part" } }, { error: "out of memory" }]);
    await expect(collect()).rejects.toThrow("out of memory");
  });
});
