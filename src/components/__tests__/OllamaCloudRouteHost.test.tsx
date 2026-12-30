import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const status = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../../lib/tauri-api", () => ({
  api: {
    ollamaServiceStatus: status.fn,
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
  },
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { CLOUD_ROUTE_ARM_MS, OllamaCloudRouteHost } from "../OllamaCloudRouteHost";
import {
  admitOllamaCloudChat,
  forgetOllamaCloudApprovals,
} from "../../lib/inference-gate";

const REASON =
  "a proxy is set, but the Ollama service running now was not started by Froglips.";

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

const q = (sel: string) => document.querySelector(sel) as HTMLButtonElement | null;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  status.fn.mockResolvedValue({
    held: null,
    proxy_id: "tor",
    cloud_bypass: REASON,
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<OllamaCloudRouteHost />));
});
afterEach(() => {
  forgetOllamaCloudApprovals();
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("OllamaCloudRouteHost", () => {
  it("names the reason and sends only after the person agrees", async () => {
    const sent = admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true });
    await flush();
    const dialog = q('[data-testid="ollama-cloud-route-confirm"]');
    expect(dialog?.textContent).toContain("Send to kimi-k2:cloud without the proxy?");
    expect(dialog?.textContent).toContain(REASON);
    const allow = q('[data-testid="ollama-cloud-route-allow"]')!;
    // Not clickable the instant it appears.
    expect(allow.disabled).toBe(true);
    act(() => vi.advanceTimersByTime(CLOUD_ROUTE_ARM_MS));
    act(() => allow.click());
    await expect(sent).resolves.toBeUndefined();
    await flush();
    expect(q('[data-testid="ollama-cloud-route-confirm"]')).toBeNull();
    // Asked once for this session.
    await expect(admitOllamaCloudChat("glm-4.6:cloud")).resolves.toBeUndefined();
  });

  it("Don't send refuses with the reason", async () => {
    const sent = admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true });
    const caught = sent.catch((e: Error) => e.message);
    await flush();
    const deny = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Don't send",
    )!;
    act(() => deny.click());
    expect(await caught).toContain(REASON);
    await flush();
    expect(q('[data-testid="ollama-cloud-route-confirm"]')).toBeNull();
  });

  it("without the host mounted nothing is asked", async () => {
    act(() => root.unmount());
    root = createRoot(host);
    await expect(
      admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true }),
    ).rejects.toThrow(REASON);
  });
});
