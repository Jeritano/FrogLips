/** A card pinned to the built-in engine runs there, with its own model. */
import { expect, it, vi } from "vitest";
import type { WorkflowCard } from "../../../types";

const h = vi.hoisted(() => ({
  loaded: "org/chat-model",
  listeners: new Map<string, (e: { payload: unknown }) => void>(),
  fetch: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    h.listeners.set(name, fn);
    return () => h.listeners.delete(name);
  },
}));
vi.mock("../../tauri-api", async () => ({
  api: {
    ...(await import("./run-env-mock")).RUN_ENV_API,
    workflowRunRecord: async () => 1,
    agentSessionMetricsRecord: async () => undefined,
    modelMetadata: async () => ({
      context_length: null,
      vision: null,
      remote: false,
      source: "native",
    }),
    nativeCurrentModel: async () => h.loaded,
    nativeLoadModel: async (id: string) => {
      h.loaded = id;
    },
    nativeCancelChat: async () => undefined,
    nativeChatStream: async ({ op_id }: { op_id: string }) =>
      h.listeners.get(`native-chunk:${op_id}`)!({
        payload: `answered by ${h.loaded}`,
      }),
  },
}));

import { cardModelToStart } from "../card-preload";
import { runWorkflow } from "../runner";

const CARD: WorkflowCard = {
  id: "a",
  name: "Reader",
  preset: "general",
  prompt: "Say hello",
  tools: [],
  schedule: null,
  model: "org/card-model",
  backend: "native",
  x: 0,
  y: 0,
};

it("loads the card's model into the built-in engine and answers with it", async () => {
  vi.stubGlobal("fetch", h.fetch);
  expect(cardModelToStart(CARD, null)).toEqual({
    model: "org/card-model",
    backend: "native",
  });
  const onCardDone = vi.fn();
  await runWorkflow(
    { cards: [CARD], edges: [] },
    { onCardDone },
    { model: "llama3:8b", signal: new AbortController().signal },
  );
  expect(onCardDone).toHaveBeenCalledWith(
    "a",
    expect.objectContaining({
      status: "ok",
      output: "answered by org/card-model",
    }),
  );
  expect(h.fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
