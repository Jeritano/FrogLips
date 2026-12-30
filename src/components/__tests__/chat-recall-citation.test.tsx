import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Memory } from "../../types";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { RecallList } from "../RecallList";
import { CitationConfirmDialog } from "../CitationConfirmDialog";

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

const memory = (id: number, content: string): Memory => ({
  id,
  content,
  conversation_id: null,
  source_msg_id: null,
  tags: "",
  status: "active",
  created_at: 1,
  last_used_at: null,
  scope: "global",
});

describe("recalled memories", () => {
  it("shows hidden characters in a recalled memory as marks, and its buttons still work", () => {
    const onDemote = vi.fn();
    const onDelete = vi.fn();
    const m = memory(3, `Prefers ${RLO}txt.sdrow${ZWSP}`);
    act(() => root.render(<RecallList memories={[m]} busyId={null} onDemote={onDemote} onDelete={onDelete} />));
    expect(labels(host.querySelector('[data-testid="recall-item-3"]')!)).toEqual(["⟦RLO⟧", "⟦ZWSP⟧"]);
    expect(HIDDEN.test(host.textContent ?? "")).toBe(false);
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="recall-demote-3"]')!.click());
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="recall-delete-3"]')!.click());
    expect(onDemote).toHaveBeenCalledWith(m);
    expect(onDelete).toHaveBeenCalledWith(m);
  });

  it("shows an ordinary memory as it is and disables a busy row", () => {
    act(() =>
      root.render(
        <RecallList memories={[memory(4, "Likes tea")]} busyId={4} onDemote={vi.fn()} onDelete={vi.fn()} />,
      ),
    );
    expect(host.querySelector(".recall-item-text")!.textContent).toBe("Likes tea");
    expect(host.querySelector('[data-testid="hidden-char"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[data-testid="recall-delete-4"]')!.disabled).toBe(true);
  });
});

describe("opening a file a citation names", () => {
  it("shows hidden characters in the file and the link the citation named as marks", () => {
    act(() =>
      root.render(
        <CitationConfirmDialog
          confirm={{ resolved: `/tmp/a${RLO}fdp.sh`, linkedFrom: `notes${ZWSP}.md`, line: 4 }}
          onCancel={vi.fn()}
          onOpen={vi.fn()}
        />,
      ),
    );
    const path = document.querySelector('[data-testid="citation-confirm-path"]')!;
    expect(labels(path)).toEqual(["⟦RLO⟧"]);
    expect(path.textContent).toBe("/tmp/a⟦RLO⟧fdp.sh:4");
    expect(labels(document.querySelector('[data-testid="citation-confirm-link"]')!)).toEqual(["⟦ZWSP⟧"]);
    const modal = document.querySelector('[data-testid="citation-confirm-modal"]')!;
    expect(HIDDEN.test(modal.textContent ?? "")).toBe(false);
  });

  it("shows an ordinary path as it is and opens on Open", () => {
    const onOpen = vi.fn();
    act(() =>
      root.render(<CitationConfirmDialog confirm={{ resolved: "/tmp/notes.md" }} onCancel={vi.fn()} onOpen={onOpen} />),
    );
    expect(document.querySelector('[data-testid="citation-confirm-path"]')!.textContent).toBe("/tmp/notes.md");
    expect(document.querySelector('[data-testid="hidden-char"]')).toBeNull();
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="citation-confirm-allow"]')!.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
