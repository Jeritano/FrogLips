/** The starter download may land after the library was closed. */
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

const m = vi.hoisted(() => ({
  pulled: () => {},
  close: () => {},
}));
vi.mock("../ModelBrowser", () => ({
  ModelBrowser: (p: { onClose: () => void; onPulled: () => void }) => {
    m.pulled = p.onPulled;
    m.close = p.onClose;
    return null;
  },
}));
vi.mock("../../lib/tauri-api", () => ({
  api: { listAllModels: async () => ({ mlx: [], ollama: [] }) },
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { EmptyChatLanding } from "../EmptyChatLanding";

describe("EmptyChatLanding starter download", () => {
  it("returns to the lane cards when it lands after closing", async () => {
    const box = document.body.appendChild(document.createElement("div"));
    const root = createRoot(box);
    const at = (id: string) =>
      box.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    await act(async () => root.render(<EmptyChatLanding modelReady={false} />));
    await act(async () => at("launchpad-download-model")!.click());
    await act(async () => vi.dynamicImportSettled());
    await act(async () => m.close());
    await act(async () => m.pulled());
    expect(at("launchpad-agent")).not.toBeNull();
    await act(async () => root.unmount());
    box.remove();
  });
});
