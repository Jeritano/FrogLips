import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { OllamaLibraryEntry, OllamaSearchPage, OllamaTag } from "../../types";

const ollamaSearch = vi.fn();
const ollamaTags = vi.fn();
vi.mock("../../lib/tauri-api", () => ({
  api: {
    ollamaSearch: (q: unknown) => ollamaSearch(q),
    ollamaTags: (m: string) => ollamaTags(m),
  },
}));

import { OllamaLibraryView } from "../OllamaLibraryView";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Props = React.ComponentProps<typeof OllamaLibraryView>;

const entry = (name: string, x: Partial<OllamaLibraryEntry> = {}) => ({
  name,
  description: `${name} text`,
  capabilities: ["tools"],
  sizes: ["27b"],
  pulls: 8_498_290,
  tag_count: 35,
  updated_relative: "October 30, 2026",
  ...x,
});
const page = (
  models: OllamaLibraryEntry[],
  next: number | null = null,
  filters: string[] = [],
): OllamaSearchPage => ({ models, next, filters });
const tag = (name: string, size: string): OllamaTag => ({
  name,
  size,
  context: "256K",
  input: "Text",
  updated: "1 month ago",
});

describe("OllamaLibraryView", () => {
  let box: HTMLDivElement;
  let root: Root;
  let props: Props;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    ollamaSearch.mockReset();
    ollamaTags.mockReset();
    box = document.createElement("div");
    document.body.appendChild(box);
    root = createRoot(box);
    props = {
      installedOllama: [],
      pull: vi.fn(),
      onStop: vi.fn(),
      requestRemove: vi.fn(),
      pulling: null,
      deleting: null,
      done: new Set(),
      errors: new Map(),
      confirmDelete: null,
      fallback: [
        {
          id: "fallback-model",
          label: "Fallback",
          desc: "Built in.",
          tags: ["vision"],
          size: "7b",
        },
      ],
      query: "",
    };
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    box.remove();
    vi.useRealTimers();
  });

  const at = (id: string) =>
    box.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const names = () => [...box.querySelectorAll("h2")].map((h) => h.textContent);
  async function settle() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
  }
  async function show(extra: Partial<Props> = {}) {
    props = { ...props, ...extra };
    await act(async () => root.render(<OllamaLibraryView {...props} />));
    await settle();
  }
  async function click(el: Element | null | undefined) {
    expect(el).toBeTruthy();
    await act(async () => (el as HTMLElement).click());
    await settle();
  }

  it("draws placeholders until the first answer", async () => {
    ollamaSearch.mockReturnValue(new Promise(() => {}));
    await show();
    expect(box.querySelectorAll(".mb-ollama-skel")).toHaveLength(8);
  });

  it("has ollama.com search, filter and sort", async () => {
    ollamaSearch.mockResolvedValue(
      page([entry("qwen3.6")], null, ["tools", "decision"]),
    );
    await show();
    expect(names()).toEqual(["qwen3.6"]);
    expect(box.textContent).toContain("8.5M downloads");
    expect(box.textContent).toContain("35 versions");
    await click(at("filter-chip-tools"));
    await click(at("filter-chip-decision"));
    await act(async () => {
      const sort = at("ollama-sort") as HTMLSelectElement;
      sort.value = "newest";
      sort.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await show({ query: "coder" });
    expect(ollamaSearch).toHaveBeenLastCalledWith({
      search: "coder",
      capabilities: ["tools", "decision"],
      newest: true,
    });
  });

  it("drops the answer to an earlier search", async () => {
    let late: (p: OllamaSearchPage) => void = () => {};
    ollamaSearch.mockReturnValueOnce(new Promise((r) => (late = r)));
    ollamaSearch.mockResolvedValue(page([entry("second")]));
    await show();
    await show({ query: "second" });
    await act(async () => late(page([entry("first")])));
    expect(names()).toEqual(["second"]);
  });

  it("loads further pages", async () => {
    ollamaSearch.mockResolvedValueOnce(page([entry("a")], 2));
    ollamaSearch.mockResolvedValueOnce(page([entry("a"), entry("b")]));
    await show();
    await click(at("ollama-load-more"));
    expect(ollamaSearch.mock.calls[1][0]).toMatchObject({ page: 2 });
    expect(names()).toEqual(["a", "b"]);
    expect(at("ollama-load-more")).toBeNull();
  });

  it("offers every version of a model", async () => {
    ollamaSearch.mockResolvedValue(page([entry("gpt-oss")]));
    ollamaTags.mockResolvedValue([
      tag("gpt-oss:20b", "14GB"),
      tag("gpt-oss:20b-cloud", ""),
    ]);
    await show({ installedOllama: [] });
    await click(at("ollama-pull-btn"));
    expect(props.pull).toHaveBeenLastCalledWith("gpt-oss");
    await click(at("ollama-versions-btn"));
    expect(ollamaTags).toHaveBeenCalledWith("gpt-oss");
    expect(at("ollama-version-gpt-oss:20b")?.textContent).toContain("14GB");
    const cloud = at("ollama-version-gpt-oss:20b-cloud");
    expect(cloud?.textContent).toContain("Ollama's servers");
    await click(cloud?.querySelector("button"));
    expect(props.pull).toHaveBeenLastCalledWith("gpt-oss:20b-cloud");
    await show({ pulling: "gpt-oss:20b" });
    await click(at("ollama-stop-btn"));
    expect(props.onStop).toHaveBeenCalledWith("gpt-oss:20b");
  });

  it("asks for a version when a model runs only on Ollama's servers", async () => {
    ollamaSearch.mockResolvedValue(
      page([entry("glm", { capabilities: ["cloud"], sizes: [], tag_count: 0 })]),
    );
    await show();
    expect(at("ollama-pull-btn")).toBeNull();
    expect(at("ollama-versions-btn")?.className).toBe("mb-pull-btn");
  });

  it("shows the built-in list and the reason when the site can't be read", async () => {
    ollamaSearch.mockRejectedValue("couldn't reach ollama.com");
    await show();
    expect(names()).toEqual(["fallback-model"]);
    expect(box.querySelector(".mb-ollama-banner")?.textContent).toContain(
      "couldn't reach ollama.com",
    );
    ollamaSearch.mockResolvedValue(page([entry("back")]));
    await click(box.querySelector(".mb-ollama-banner button"));
    expect(names()).toEqual(["back"]);
  });

  it("keeps the sizes apart in the built-in list, and maps its filter tags", async () => {
    ollamaSearch.mockRejectedValue("offline");
    const item = (id: string, tags: string[]) => ({
      id,
      label: id,
      desc: "Built in.",
      tags,
      size: id.split(":")[1],
    });
    await show({
      fallback: [
        item("qwen3:8b", ["reasoning"]),
        item("qwen3:32b", ["embed"]),
      ],
      installedOllama: [{ id: "qwen3:8b", size_bytes: 1, backend: "ollama" }],
    });
    const cards = [
      ...box.querySelectorAll('[data-testid="ollama-library-card"]'),
    ];
    expect(cards[0].textContent).toContain("Remove");
    expect(cards[1].textContent).not.toContain("Remove");
    expect(
      cards[1].querySelector('[data-testid="ollama-pull-btn"]'),
    ).not.toBeNull();
    await click(at("filter-chip-thinking"));
    expect(names()).toEqual(["qwen3:8b"]);
    await click(at("filter-chip-thinking"));
    await click(at("filter-chip-embedding"));
    expect(names()).toEqual(["qwen3:32b"]);
  });
});
