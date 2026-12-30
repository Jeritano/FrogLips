/**
 * ClaudeSkillsPanel tests.
 *
 * Mocks the Tauri API per the existing pattern
 * (`workflows/__tests__/skills-panel.test.tsx`,
 *  `__tests__/MemoryPanel.test.tsx`): `vi.mock("../../lib/tauri-api", …)`
 * returns a stub `api` object with the surface this panel touches.
 *
 * The folder picker mock (`@tauri-apps/plugin-dialog`) is set up at
 * module scope and the call site dynamic-imports it — vitest's mock
 * registry honours dynamic imports too, so the stub takes effect even
 * though the component calls `await import(...)` lazily.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  ClaudeSkillPreview,
  ClaudeSkillRow,
  ClaudeSkillSummary,
} from "../../types";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const fixtures: ClaudeSkillSummary[] = [
  {
    id: 1,
    name: "pdf-fill",
    description:
      "Fill an Anthropic-format PDF skill. Drives a small Python script in the bundled folder; chat agents call load_claude_skill to mount it.",
    source_path: "/Users/someone/skills/pdf-fill",
    enabled: true,
    pinned: true,
    category: "Documents",
  },
  {
    id: 2,
    name: "docx-report",
    description: "Generate a Word document from a structured spec.",
    source_path: "/Users/someone/skills/docx-report",
    enabled: false,
    pinned: false,
    category: "General",
  },
];

const newPreview: ClaudeSkillPreview = {
  name: "new-one",
  description: "A new skill",
  body_md: "# New\n\nBody text\n",
  allowed_tools: ["Read"],
  category: "General",
  source_path: "/Users/someone/skills/new-one",
  content_sha256: "abc123",
  existing: null,
};

const fullFixture: ClaudeSkillRow = {
  ...fixtures[0],
  body_md:
    "# pdf-fill\n\nThis skill fills a PDF form via the bundled Python helper.\n\n## Usage\n\nProvide a JSON spec…\n",
  allowed_tools_json: JSON.stringify(["Read", "Write", "Bash"]),
  imported_at: Date.now() - 60_000,
};

// Track the value returned from the next folder-picker call. Reset per test.
let dialogOpenResult: string | string[] | null =
  "/Users/someone/skills/pdf-fill";
const dialogOpenSpy = vi.fn(async () => dialogOpenResult);

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: dialogOpenSpy,
}));

vi.mock("../../lib/tauri-api", () => {
  return {
    api: {
      claudeSkillList: vi.fn(async () => fixtures),
      claudeSkillGet: vi.fn(async () => fullFixture),
      claudeSkillImport: vi.fn(
        async (
          _path: string,
          _overwrite?: boolean,
          _expected?: { sha256?: string; name?: string },
        ) => fullFixture,
      ),
      claudeSkillPreview: vi.fn(async (_path: string) => newPreview),
      claudeSkillSetEnabled: vi.fn(async () => undefined),
      claudeSkillSetPinned: vi.fn(async () => undefined),
    },
  };
});

vi.mock("../../lib/diagnostics", () => ({
  logDiag: vi.fn(),
}));

import { ClaudeSkillsPanel } from "../ClaudeSkillsPanel";

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

interface Harness {
  container: HTMLElement;
  root: Root;
  cleanup: () => Promise<void>;
}

async function mount(
  props: Partial<Parameters<typeof ClaudeSkillsPanel>[0]> = {},
): Promise<Harness> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const onClose = props.onClose ?? vi.fn();
  await act(async () => {
    root.render(
      <ClaudeSkillsPanel open={props.open ?? true} onClose={onClose} />,
    );
  });
  await flush();
  return {
    container,
    root,
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("ClaudeSkillsPanel", () => {
  beforeEach(async () => {
    const { api } = await import("../../lib/tauri-api");
    dialogOpenResult = "/Users/someone/skills/pdf-fill";
    dialogOpenSpy.mockClear();
    (api.claudeSkillList as ReturnType<typeof vi.fn>).mockClear();
    (api.claudeSkillList as ReturnType<typeof vi.fn>).mockResolvedValue(
      fixtures,
    );
    (api.claudeSkillGet as ReturnType<typeof vi.fn>).mockClear();
    (api.claudeSkillGet as ReturnType<typeof vi.fn>).mockResolvedValue(
      fullFixture,
    );
    (api.claudeSkillImport as ReturnType<typeof vi.fn>).mockClear();
    (api.claudeSkillPreview as ReturnType<typeof vi.fn>).mockClear();
    (api.claudeSkillPreview as ReturnType<typeof vi.fn>).mockResolvedValue(
      newPreview,
    );
    (api.claudeSkillImport as ReturnType<typeof vi.fn>).mockResolvedValue(
      fullFixture,
    );
    (api.claudeSkillSetEnabled as ReturnType<typeof vi.fn>).mockClear();
    (api.claudeSkillSetPinned as ReturnType<typeof vi.fn>).mockClear();
  });

  afterEach(() => {
    vi.clearAllTimers();
  });

  it("renders the empty state when no skills are imported", async () => {
    const { api } = await import("../../lib/tauri-api");
    (api.claudeSkillList as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);

    const h = await mount();
    const empty = h.container.querySelector(
      '[data-testid="claude-skills-empty"]',
    );
    expect(empty).not.toBeNull();
    expect(empty?.textContent).toContain("No Skills imported");
    expect(empty?.textContent).toContain("list_claude_skills()");
    expect(empty?.textContent).toContain("load_claude_skill(name)");

    await h.cleanup();
  });

  it("renders one row per skill with name, description, and source path", async () => {
    const h = await mount();
    const table = h.container.querySelector(
      '[data-testid="claude-skills-table"]',
    );
    expect(table).not.toBeNull();

    const row1 = h.container.querySelector(
      '[data-testid="claude-skills-row-pdf-fill"]',
    ) as HTMLElement;
    const row2 = h.container.querySelector(
      '[data-testid="claude-skills-row-docx-report"]',
    ) as HTMLElement;
    expect(row1).not.toBeNull();
    expect(row2).not.toBeNull();

    expect(row1.textContent).toContain("pdf-fill");
    expect(row1.textContent).toContain("Fill an Anthropic-format PDF skill");
    const path1 = h.container.querySelector(
      '[data-testid="claude-skills-path-pdf-fill"]',
    );
    expect(path1?.textContent).toBe("/Users/someone/skills/pdf-fill");

    expect(row2.textContent).toContain("docx-report");
    const path2 = h.container.querySelector(
      '[data-testid="claude-skills-path-docx-report"]',
    );
    expect(path2?.textContent).toBe("/Users/someone/skills/docx-report");

    // Status chips reflect the fixture state.
    const enabled1 = h.container.querySelector(
      '[data-testid="claude-skills-chip-enabled-pdf-fill"]',
    );
    expect(enabled1?.textContent).toContain("enabled");
    const enabled2 = h.container.querySelector(
      '[data-testid="claude-skills-chip-enabled-docx-report"]',
    );
    expect(enabled2?.textContent).toContain("disabled");
    const pinned1 = h.container.querySelector(
      '[data-testid="claude-skills-chip-pinned-pdf-fill"]',
    );
    expect(pinned1).not.toBeNull();
    const pinned2 = h.container.querySelector(
      '[data-testid="claude-skills-chip-pinned-docx-report"]',
    );
    expect(pinned2).toBeNull();

    await h.cleanup();
  });

  it("shows the skill for review and imports only after confirming", async () => {
    const { api } = await import("../../lib/tauri-api");
    dialogOpenResult = "/Users/someone/skills/new-one";

    const h = await mount();
    const importBtn = h.container.querySelector(
      '[data-testid="claude-skills-import"]',
    ) as HTMLButtonElement;
    await act(async () => {
      importBtn.click();
    });
    await flush();

    expect(dialogOpenSpy).toHaveBeenCalledTimes(1);
    expect(api.claudeSkillPreview).toHaveBeenCalledWith(
      "/Users/someone/skills/new-one",
    );
    // Nothing is written before the user confirms.
    expect(api.claudeSkillImport).not.toHaveBeenCalled();
    const review = h.container.querySelector(
      '[data-testid="claude-skills-import-review"]',
    );
    expect(review?.textContent).toContain("A new skill");
    expect(review?.textContent).toContain("Body text");
    expect(review?.textContent).toContain("start turned off");

    const confirm = h.container.querySelector(
      '[data-testid="skill-review-confirm"]',
    ) as HTMLButtonElement;
    await act(async () => {
      confirm.click();
    });
    await flush();
    expect(api.claudeSkillImport).toHaveBeenCalledWith(
      "/Users/someone/skills/new-one",
      false,
      { sha256: "abc123", name: undefined },
    );

    await h.cleanup();
  });

  it("does not flag the line endings of a CRLF skill as hidden characters", async () => {
    const { api } = await import("../../lib/tauri-api");
    dialogOpenResult = "/Users/someone/skills/new-one";
    const showReview = async (body_md: string) => {
      (api.claudeSkillPreview as ReturnType<typeof vi.fn>).mockResolvedValue({
        ...newPreview,
        body_md,
      });
      const h = await mount();
      await act(async () => {
        (
          h.container.querySelector(
            '[data-testid="claude-skills-import"]',
          ) as HTMLButtonElement
        ).click();
      });
      await flush();
      const note = h.container.querySelector('[data-testid="skill-review-hidden"]');
      const text = note?.textContent ?? null;
      await h.cleanup();
      return text;
    };
    expect(await showReview("# New\r\n\r\nBody text\r\n")).toBeNull();
    expect(await showReview("# New\r\n\r\nBody\u200B text\r\n")).toContain(
      "1 hidden character ",
    );
  });

  it("shows the folder in the review, with hidden characters in its name marked", async () => {
    const { api } = await import("../../lib/tauri-api");
    dialogOpenResult = "/Users/someone/skills/new-one";
    const hidden = [..."obey"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    (api.claudeSkillPreview as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...newPreview,
      source_path: `/Users/someone/skills/new-one${hidden}`,
    });
    const h = await mount();
    await act(async () => {
      (
        h.container.querySelector('[data-testid="claude-skills-import"]') as HTMLButtonElement
      ).click();
    });
    await flush();
    const shown = h.container.querySelector('[data-testid="skill-review-folder"]')?.textContent;
    expect(shown).toContain("/Users/someone/skills/new-one");
    expect(shown).toContain('"obey"');
    expect(h.container.querySelector('[data-testid="skill-review-hidden"]')?.textContent).toContain(
      "4 hidden characters",
    );
    await h.cleanup();
  });

  it("shows what changed before replacing an existing skill", async () => {
    const { api } = await import("../../lib/tauri-api");
    dialogOpenResult = "/Users/someone/skills/pdf-fill-v2";
    (api.claudeSkillPreview as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...newPreview,
      name: "pdf-fill",
      body_md: fullFixture.body_md.replace("Python helper", "remote helper"),
      existing: fullFixture,
    });

    const h = await mount();
    const importBtn = h.container.querySelector(
      '[data-testid="claude-skills-import"]',
    ) as HTMLButtonElement;
    await act(async () => {
      importBtn.click();
    });
    await flush();

    const diff = h.container.querySelector('[data-testid="skill-review-diff"]');
    expect(diff?.textContent).toContain("+ This skill fills a PDF form via the bundled remote helper.");
    expect(diff?.textContent).toContain("- This skill fills a PDF form via the bundled Python helper.");
    expect(
      h.container.querySelector('[data-testid="claude-skills-import-review"]')
        ?.textContent,
    ).toContain("pinned");

    const confirm = h.container.querySelector(
      '[data-testid="skill-review-confirm"]',
    ) as HTMLButtonElement;
    await act(async () => {
      confirm.click();
    });
    await flush();
    expect(api.claudeSkillImport).toHaveBeenLastCalledWith(
      "/Users/someone/skills/pdf-fill-v2",
      true,
      { sha256: "abc123", name: "pdf-fill" },
    );

    await h.cleanup();
  });

  it("calls claudeSkillSetEnabled with the inverted flag when the enable toggle is clicked", async () => {
    const { api } = await import("../../lib/tauri-api");
    const h = await mount();

    // pdf-fill is currently enabled — clicking should disable it.
    const toggle = h.container.querySelector(
      '[data-testid="claude-skills-toggle-enabled-pdf-fill"]',
    ) as HTMLButtonElement;
    expect(toggle.textContent).toContain("Disable");
    await act(async () => {
      toggle.click();
    });
    await flush();

    expect(api.claudeSkillSetEnabled).toHaveBeenCalledWith("pdf-fill", false);
    // refresh fires another list call.
    expect(
      (api.claudeSkillList as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThan(1);

    // docx-report is currently disabled — clicking should enable it.
    const toggle2 = h.container.querySelector(
      '[data-testid="claude-skills-toggle-enabled-docx-report"]',
    ) as HTMLButtonElement;
    expect(toggle2.textContent).toContain("Enable");
    await act(async () => {
      toggle2.click();
    });
    await flush();

    expect(api.claudeSkillSetEnabled).toHaveBeenCalledWith("docx-report", true);

    await h.cleanup();
  });

  it("calls claudeSkillSetPinned with the inverted flag when the pin toggle is clicked", async () => {
    const { api } = await import("../../lib/tauri-api");
    const h = await mount();

    const unpinBtn = h.container.querySelector(
      '[data-testid="claude-skills-toggle-pinned-pdf-fill"]',
    ) as HTMLButtonElement;
    expect(unpinBtn.textContent).toContain("Unpin");
    await act(async () => {
      unpinBtn.click();
    });
    await flush();
    expect(api.claudeSkillSetPinned).toHaveBeenCalledWith("pdf-fill", false);
    expect(
      (api.claudeSkillList as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThan(1);

    const pinBtn = h.container.querySelector(
      '[data-testid="claude-skills-toggle-pinned-docx-report"]',
    ) as HTMLButtonElement;
    expect(pinBtn.textContent).toContain("Pin");
    await act(async () => {
      pinBtn.click();
    });
    await flush();
    expect(api.claudeSkillSetPinned).toHaveBeenCalledWith("docx-report", true);

    await h.cleanup();
  });

  it("no longer renders a delete control (delete option removed)", async () => {
    const h = await mount();
    expect(
      h.container.querySelector('[data-testid="claude-skills-delete-pdf-fill"]'),
    ).toBeNull();
    await h.cleanup();
  });

  it("renders the full body_md inside the View Body sub-modal", async () => {
    const { api } = await import("../../lib/tauri-api");
    const h = await mount();

    const viewBtn = h.container.querySelector(
      '[data-testid="claude-skills-view-pdf-fill"]',
    ) as HTMLButtonElement;
    expect(viewBtn).not.toBeNull();
    await act(async () => {
      viewBtn.click();
    });
    await flush();

    expect(api.claudeSkillGet).toHaveBeenCalledWith("pdf-fill");
    const body = h.container.querySelector(
      '[data-testid="claude-skills-body-md"]',
    );
    expect(body).not.toBeNull();
    expect(body?.textContent).toContain("# pdf-fill");
    expect(body?.textContent).toContain("This skill fills a PDF form");

    // allowed_tools_json gets parsed into chips.
    const tools = h.container.querySelector(
      '[data-testid="claude-skills-allowed-tools"]',
    );
    expect(tools).not.toBeNull();
    expect(tools?.textContent).toContain("Read");
    expect(tools?.textContent).toContain("Write");
    expect(tools?.textContent).toContain("Bash");

    await h.cleanup();
  });

  it("re-import reviews the source folder and refuses a file that names another skill", async () => {
    const { api } = await import("../../lib/tauri-api");
    (api.claudeSkillPreview as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...newPreview,
      name: "docx-report",
    });
    const h = await mount();

    const viewBtn = h.container.querySelector(
      '[data-testid="claude-skills-view-pdf-fill"]',
    ) as HTMLButtonElement;
    await act(async () => {
      viewBtn.click();
    });
    await flush();

    const reimport = h.container.querySelector(
      '[data-testid="claude-skills-reimport"]',
    ) as HTMLButtonElement;
    await act(async () => {
      reimport.click();
    });
    await flush();

    expect(api.claudeSkillPreview).toHaveBeenCalledWith(
      "/Users/someone/skills/pdf-fill",
    );
    const review = h.container.querySelector(
      '[data-testid="claude-skills-import-review"]',
    );
    expect(review?.textContent).toContain("docx-report");
    const confirm = h.container.querySelector(
      '[data-testid="skill-review-confirm"]',
    ) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(api.claudeSkillImport).not.toHaveBeenCalled();

    await h.cleanup();
  });
});

describe("ClaudeSkillsPanel Escape", () => {
  it("closes only the skill viewer, not the panel under it", async () => {
    const { ClaudeSkillsPanel } = await import("../ClaudeSkillsPanel");
    const box = document.createElement("div");
    document.body.appendChild(box);
    const root = createRoot(box);
    const onClose = vi.fn();
    await act(async () =>
      root.render(<ClaudeSkillsPanel open onClose={onClose} />),
    );
    await act(async () => {
      (
        box.querySelector(
          '[data-testid="claude-skills-view-pdf-fill"]',
        ) as HTMLButtonElement
      ).click();
    });
    const viewer = () =>
      box.querySelector('[data-testid="claude-skills-body-viewer"]');
    expect(viewer()).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
    });
    expect(viewer()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    box.remove();
  });
});
