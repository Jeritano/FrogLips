import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useCitationOpener, type CitationOpener } from "../useCitationOpener";

const resolveTarget = vi.fn();
const openInEditor = vi.fn();
vi.mock("../../lib/tauri-api", () => ({
  api: {
    agentResolveOpenTarget: (...a: unknown[]) => resolveTarget(...a),
    agentOpenPathInEditor: (...a: unknown[]) => openInEditor(...a),
  },
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let opener: CitationOpener | null = null;
const errors: string[] = [];
const opened: string[] = [];

function Harness({ workspace }: { workspace: string | null }) {
  opener = useCitationOpener(
    workspace,
    (m) => errors.push(m),
    (l) => opened.push(l),
  );
  return (
    <div onClick={opener.onCitationClick}>
      <a className="citation-chip" data-path="src/a.ts" data-line="3">
        a
      </a>
      <a className="citation-chip" data-path="src/b.ts">
        b
      </a>
      <a className="citation-chip" data-path="../x.ts">
        x
      </a>
    </div>
  );
}

function mount(workspace: string | null = "/w") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness workspace={workspace} />);
  });
}

async function click(path: string) {
  const chip = container!.querySelector(`[data-path="${path}"]`)!;
  await act(async () => {
    chip.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function confirm() {
  await act(async () => {
    opener!.confirmOpen();
  });
}

beforeEach(() => {
  errors.length = 0;
  opened.length = 0;
  resolveTarget.mockReset();
  openInEditor.mockReset().mockResolvedValue("open");
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

describe("useCitationOpener", () => {
  it("asks about the real file a link points to, and opens that file", async () => {
    resolveTarget.mockResolvedValue({
      path: "/Users/me/elsewhere/tool.ts",
      redirected: true,
    });
    mount();
    await click("src/a.ts");
    expect(resolveTarget).toHaveBeenCalledWith("/w/src/a.ts");
    expect(openInEditor).not.toHaveBeenCalled();
    expect(opener!.citationConfirm).toEqual({
      resolved: "/Users/me/elsewhere/tool.ts",
      linkedFrom: "/w/src/a.ts",
      line: 3,
    });
    await confirm();
    expect(openInEditor).toHaveBeenCalledWith("/Users/me/elsewhere/tool.ts", 3);
    expect(opened).toEqual(["text editor"]);
  });

  it("asks once per file, not once per session", async () => {
    resolveTarget.mockImplementation(async (p: string) => ({
      path: p,
      redirected: false,
    }));
    mount();
    await click("src/a.ts");
    expect(opener!.citationConfirm?.linkedFrom).toBeUndefined();
    await confirm();
    expect(openInEditor).toHaveBeenCalledTimes(1);

    // The same file again opens straight away.
    await click("src/a.ts");
    expect(openInEditor).toHaveBeenCalledTimes(2);
    expect(opener!.citationConfirm).toBeNull();

    // A different file still asks.
    await click("src/b.ts");
    expect(openInEditor).toHaveBeenCalledTimes(2);
    expect(opener!.citationConfirm?.resolved).toBe("/w/src/b.ts");
  });

  it("reports a file the backend refuses, and opens nothing", async () => {
    resolveTarget.mockRejectedValue("not a text or source file");
    mount();
    await click("src/a.ts");
    expect(opener!.citationConfirm).toBeNull();
    expect(openInEditor).not.toHaveBeenCalled();
    expect(errors[0]).toContain("not a text or source file");
  });

  it("refuses paths that leave the workspace before asking the backend", async () => {
    mount();
    await click("../x.ts");
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(errors[0]).toContain("escapes the workspace");
  });
});
