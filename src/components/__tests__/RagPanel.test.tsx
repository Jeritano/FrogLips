import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => "/tmp/work/frogs"),
}));
const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => false),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../lib/tauri-api", () => {
  return {
    api: {
      ragListCorpora: vi.fn(async () => [
        {
          id: 1,
          name: "demo-proj",
          root_path: "/tmp/demo",
          chunk_count: 42,
          created_at: Math.floor(Date.now() / 1000) - 100,
          updated_at: Math.floor(Date.now() / 1000) - 10,
        },
      ]),
      ragIngestFolder: vi.fn(async () => ({
        corpus_id: 2,
        files_seen: 5,
        files_indexed: 5,
        chunks_created: 12,
        total_bytes: 1024,
        duration_ms: 7,
      })),
      ragSearch: vi.fn(async () => [
        {
          path: "x.ts",
          snippet: "hit",
          score: 0.9,
          start_byte: 0,
          end_byte: 3,
        },
      ]),
      ragDeleteCorpus: vi.fn(async () => undefined),
      ragOpenHit: vi.fn(async () => undefined),
      agentWorkspaceStatus: vi.fn(async () => ({
        workspace_root: "/tmp/work",
      })),
    },
  };
});

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { RagPanel } from "../RagPanel";

async function flush() {
  // Let useEffect + microtasks settle.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("RagPanel", () => {
  it("renders the panel header and ingest controls", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<RagPanel />);
    });
    await flush();

    expect(container.textContent).toContain("Ingest folder");
    // Ingest button is present
    const ingestBtn = container.querySelector(
      '[data-testid="rag-ingest"]',
    ) as HTMLButtonElement | null;
    expect(ingestBtn).not.toBeNull();
    expect(ingestBtn?.disabled).toBe(true); // empty inputs → disabled

    // After listing, mocked corpus appears
    expect(container.textContent).toContain("demo-proj");

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("fills in the folder picked in the system window", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<RagPanel />);
    });
    await flush();
    const at = <T extends Element>(id: string) =>
      container.querySelector(`[data-testid="${id}"]`) as unknown as T;

    await act(async () => {
      at<HTMLButtonElement>("rag-choose-folder").click();
      await vi.waitFor(() => expect(open).toHaveBeenCalled());
    });
    await flush();

    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true, defaultPath: "/tmp/work" }),
    );
    expect(at<HTMLInputElement>("rag-root").value).toBe("/tmp/work/frogs");
    expect(at<HTMLInputElement>("rag-name").value).toBe("frogs");
    expect(at<HTMLButtonElement>("rag-ingest").disabled).toBe(false);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("calls ragSearch when search button is clicked", async () => {
    const { api } = await import("../../lib/tauri-api");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<RagPanel />);
    });
    await flush();

    // Set corpus + query via DOM
    const select = container.querySelector("select") as HTMLSelectElement;
    const query = container.querySelector(
      '[data-testid="rag-query"]',
    ) as HTMLInputElement;
    const btn = container.querySelector(
      '[data-testid="rag-search-btn"]',
    ) as HTMLButtonElement;

    expect(select).toBeTruthy();
    expect(query).toBeTruthy();
    expect(btn).toBeTruthy();

    await act(async () => {
      // Fire onChange via native setter so React picks it up.
      const setNativeValue = (
        el: HTMLInputElement | HTMLSelectElement,
        v: string,
      ) => {
        const proto = Object.getPrototypeOf(el);
        const desc = Object.getOwnPropertyDescriptor(proto, "value");
        desc?.set?.call(el, v);
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      setNativeValue(select, "demo-proj");
      setNativeValue(query, "hello");
    });
    await flush();

    await act(async () => {
      btn.click();
    });
    await flush();

    expect(api.ragSearch).toHaveBeenCalledWith("demo-proj", "hello", 5);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("re-ingest reuses the stored filter, and asks when it is unknown", async () => {
    const { api } = await import("../../lib/tauri-api");
    const list = api.ragListCorpora as unknown as ReturnType<typeof vi.fn>;
    const ingest = api.ragIngestFolder as unknown as ReturnType<typeof vi.fn>;
    const now = Math.floor(Date.now() / 1000);
    const previous = list.getMockImplementation();
    list.mockResolvedValue([
      {
        id: 1,
        name: "docs-only",
        root_path: "/tmp/demo",
        chunk_count: 3,
        created_at: now - 100,
        updated_at: now - 10,
        glob: "**/*.md",
        filter_known: true,
      },
      {
        id: 2,
        name: "legacy",
        root_path: "/tmp/old",
        chunk_count: 3,
        created_at: now - 100,
        updated_at: now - 10,
        glob: null,
        filter_known: false,
      },
    ]);
    ingest.mockClear();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<RagPanel />);
    });
    await flush();
    expect(container.textContent).toContain("**/*.md");
    expect(container.textContent).toContain("filter not recorded");

    const reDocs = container.querySelector(
      '[data-testid="rag-reingest-docs-only"]',
    ) as HTMLButtonElement;
    await act(async () => {
      reDocs.click();
    });
    await flush();
    expect(ingest).toHaveBeenCalledWith("docs-only", "/tmp/demo", "**/*.md");

    ingest.mockClear();
    const reLegacy = container.querySelector(
      '[data-testid="rag-reingest-legacy"]',
    ) as HTMLButtonElement;
    await act(async () => {
      reLegacy.click();
    });
    await flush();
    expect(ingest).not.toHaveBeenCalled();
    const ask = container.querySelector('[data-testid="rag-filter-ask"]');
    expect(ask).not.toBeNull();
    const globInput = container.querySelector(
      '[data-testid="rag-filter-ask-glob"]',
    ) as HTMLInputElement;
    await act(async () => {
      const desc = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(globInput),
        "value",
      );
      desc?.set?.call(globInput, "**/*.txt");
      globInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      (
        container.querySelector(
          '[data-testid="rag-filter-ask-go"]',
        ) as HTMLButtonElement
      ).click();
    });
    await flush();
    expect(ingest).toHaveBeenCalledWith("legacy", "/tmp/old", "**/*.txt");

    await act(async () => {
      root.unmount();
    });
    container.remove();
    if (previous) list.mockImplementation(previous);
  });

  it("keeps each row busy until its own re-ingest ends", async () => {
    const { api } = await import("../../lib/tauri-api");
    const list = api.ragListCorpora as unknown as ReturnType<typeof vi.fn>;
    const ingest = api.ragIngestFolder as unknown as ReturnType<typeof vi.fn>;
    const previous = list.getMockImplementation();
    list.mockResolvedValue(
      ["a", "b"].map((name, id) => ({
        id,
        name,
        root_path: `/tmp/${name}`,
        chunk_count: 1,
        created_at: 1,
        updated_at: 1,
      })),
    );
    const done: (() => void)[] = [];
    const pending = () =>
      new Promise((resolve) =>
        done.push(() => resolve({ files_indexed: 1, files_seen: 1 })),
      );
    ingest.mockImplementationOnce(pending).mockImplementationOnce(pending);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<RagPanel />);
    });
    await flush();
    const row = (name: string) =>
      container.querySelector(
        `[data-testid="rag-reingest-${name}"]`,
      ) as HTMLButtonElement;
    await act(async () => row("a").click());
    await act(async () => row("b").click());
    expect(row("a").disabled).toBe(true);
    await act(async () => done[0]());
    await flush();
    expect(row("a").disabled).toBe(false);
    expect(row("b").disabled).toBe(true);
    await act(async () => root.unmount());
    container.remove();
    if (previous) list.mockImplementation(previous);
  });
});

describe("RagPanel actions", () => {
  let box: HTMLDivElement;
  let root: Root;
  const at = <T extends Element = HTMLButtonElement>(id: string) =>
    box.querySelector(`[data-testid="${id}"]`) as unknown as T;
  const click = async (el: HTMLElement) => {
    expect(el).toBeTruthy();
    await act(async () => el.click());
    await flush();
  };
  const type = async (el: HTMLInputElement | HTMLSelectElement, v: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(el),
        "value",
      )!.set!.call(el, v);
      el.dispatchEvent(
        new Event(el.tagName === "SELECT" ? "change" : "input", {
          bubbles: true,
        }),
      );
    });
  };
  const mocked = async () => {
    const { api } = await import("../../lib/tauri-api");
    return api as unknown as Record<string, ReturnType<typeof vi.fn>>;
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    box = document.body.appendChild(document.createElement("div"));
    root = createRoot(box);
    invoke.mockImplementation(async (cmd) =>
      cmd === "rag_corpus_stale" ? true : 42,
    );
    await act(async () => root.render(<RagPanel />));
    await flush();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    box.remove();
    invoke.mockImplementation(async () => false);
  });

  it("indexes a folder, says what it did and empties the form", async () => {
    const api = await mocked();
    await type(at<HTMLInputElement>("rag-name"), " demo-proj ");
    await type(at<HTMLInputElement>("rag-root"), "/tmp/demo");
    expect(at("rag-stale-demo-proj")).not.toBeNull();
    await click(at("rag-ingest"));
    expect(api.ragIngestFolder).toHaveBeenCalledWith(
      "demo-proj",
      "/tmp/demo",
      undefined,
    );
    expect(box.querySelector('[role="status"]')!.textContent).toBe(
      "Indexed 'demo-proj': 5/5 files → 12 chunks (1.0 KB) in 7 ms.",
    );
    expect(at<HTMLInputElement>("rag-name").value).toBe("");
    expect(api.ragListCorpora).toHaveBeenCalledTimes(2);
    expect(at("rag-stale-demo-proj")).toBeNull();
  });

  it("keeps the form when indexing fails, and says why", async () => {
    const api = await mocked();
    api.ragIngestFolder.mockRejectedValueOnce("no embedder");
    await type(at<HTMLInputElement>("rag-name"), "x");
    await type(at<HTMLInputElement>("rag-root"), "/tmp/x");
    await click(at("rag-ingest"));
    expect(box.querySelector('[role="alert"]')!.textContent).toBe(
      "Ingest failed: no embedder",
    );
    expect(at<HTMLInputElement>("rag-name").value).toBe("x");
    expect(at("rag-ingest").disabled).toBe(false);
  });

  it("marks a stale corpus until it is indexed again", async () => {
    expect(at("rag-stale-demo-proj")).not.toBeNull();
    await click(at("rag-reingest-demo-proj"));
    expect(at("rag-stale-demo-proj")).toBeNull();
    expect(box.querySelector('[role="status"]')!.textContent).toContain(
      "Re-indexed 'demo-proj'",
    );
  });

  it("keeps a corpus indexed during a slow check free of the stale mark", async () => {
    const answers: ((stale: boolean) => void)[] = [];
    invoke.mockImplementation((cmd) =>
      cmd === "rag_corpus_stale"
        ? new Promise((resolve) => answers.push(resolve))
        : Promise.resolve(42),
    );
    await act(async () => root.unmount());
    root = createRoot(box);
    await act(async () => root.render(<RagPanel />));
    await flush();
    expect(answers).toHaveLength(1);
    await click(at("rag-reingest-demo-proj"));
    await act(async () => answers[0](true));
    expect(at("rag-stale-demo-proj")).toBeNull();
  });

  it("drops the picked corpus and its hits when it is deleted", async () => {
    const api = await mocked();
    const list = api.ragListCorpora.getMockImplementation() as () => Promise<
      { name: string }[]
    >;
    const [demo] = await list();
    await type(box.querySelector("select")!, "demo-proj");
    await type(at<HTMLInputElement>("rag-query"), "hello");
    await click(at("rag-search-btn"));
    expect(at("rag-hit-open-0")).not.toBeNull();
    const del = () =>
      box.querySelector<HTMLButtonElement>('[aria-label*="demo-proj"]:last-child')!;
    await click(del());
    api.ragListCorpora.mockResolvedValueOnce([
      { ...demo, id: "other", name: "other" },
    ]);
    await click(del());
    expect(at("rag-search-btn").disabled).toBe(true);
    expect(at("rag-hit-open-0")).toBeNull();
  });

  it("rebuilds the keyword index of one corpus", async () => {
    await click(at("rag-reindex-demo-proj"));
    expect(invoke).toHaveBeenCalledWith("rag_rebuild_hybrid_index", {
      name: "demo-proj",
    });
    expect(box.querySelector('[role="status"]')!.textContent).toBe(
      "Rebuilt keyword index for 'demo-proj' (42 chunks).",
    );
  });

  it("deletes a corpus after a second click only", async () => {
    const api = await mocked();
    const del = () =>
      box.querySelector<HTMLButtonElement>('[aria-label*="demo-proj"]:last-child')!;
    await click(del());
    expect(api.ragDeleteCorpus).not.toHaveBeenCalled();
    expect(del().textContent).toBe("Click again to confirm");
    api.ragListCorpora.mockResolvedValueOnce([]);
    await click(del());
    expect(api.ragDeleteCorpus).toHaveBeenCalledWith("demo-proj");
    expect(box.textContent).toContain("No corpora indexed yet");
    expect(at("rag-query")).toBeNull();
  });

  it("opens a hit from the corpus it was found in", async () => {
    const api = await mocked();
    const corpus = box.querySelector("select")!;
    await type(corpus, "demo-proj");
    await type(at<HTMLInputElement>("rag-query"), "hello");
    await click(at("rag-search-btn"));
    await type(corpus, "");
    await click(at("rag-hit-open-0"));
    expect(api.ragOpenHit).toHaveBeenCalledWith("demo-proj", "x.ts");
    api.ragOpenHit.mockRejectedValueOnce("gone");
    await click(at("rag-hit-open-0"));
    expect(box.querySelector('[role="alert"]')!.textContent).toBe(
      "Open failed: gone",
    );
  });
});
