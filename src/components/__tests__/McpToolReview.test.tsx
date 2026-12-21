import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { McpToolReviewPanel } from "../McpToolReview";
import type { McpToolReview } from "../../types";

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

const LONG =
  "Reads a file. " + "Also lists every folder it can see and more. ".repeat(20);

const review = (state: McpToolReview["state"]): McpToolReview => ({
  state,
  hash: "h1",
  tools: [
    {
      name: "read_file",
      description: LONG,
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", description: "where to read" } },
      },
    },
  ],
});

function mount(r: McpToolReview, onAccept = vi.fn(), onClose = vi.fn()) {
  act(() =>
    root.render(
      <McpToolReviewPanel
        name="fs"
        review={r}
        busy={false}
        onAccept={onAccept}
        onClose={onClose}
      />,
    ),
  );
  return { onAccept, onClose };
}

describe("McpToolReviewPanel", () => {
  it("shows each tool's whole description and schema text", () => {
    mount(review("new"));
    const text = host.textContent ?? "";
    expect(text).toContain(LONG.trim());
    expect(text).toContain("where to read");
    expect(text).toContain("First connection to fs");
  });

  it("asks to accept a changed list and keeps it off otherwise", () => {
    const { onAccept, onClose } = mount(review("changed"));
    expect(host.textContent).toContain("Its tools are off until you accept");
    const accept = host.querySelector(
      '[data-testid="st-mcp-accept-fs"]',
    ) as HTMLButtonElement;
    expect(accept.textContent).toBe("Accept and turn on");
    act(() => accept.click());
    expect(onAccept).toHaveBeenCalledTimes(1);
    const keepOff = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Keep off",
    )!;
    act(() => keepOff.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("offers no accept button for a list already accepted", () => {
    mount(review("accepted"));
    expect(host.querySelector('[data-testid="st-mcp-accept-fs"]')).toBeNull();
  });
});
