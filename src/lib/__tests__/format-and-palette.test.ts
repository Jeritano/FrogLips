import { describe, expect, it, vi } from "vitest";
import { fmtBytesBinary, relTime, relTimeEpoch, shortAge } from "../format";
import { getCodeTheme, setCodeTheme } from "../appearance";
import { getSyntaxTheme, setSyntaxTheme } from "../syntax-theme";
import { parseWorkflow } from "../../types";

// This environment has no localStorage of its own.
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
});

describe("relative time", () => {
  it("does not say 0 years for 362 days", () => {
    const then = Date.now() - 362 * 86_400_000;
    expect(relTime(new Date(then).toISOString())).toBe("12 months ago");
    expect(relTimeEpoch(then / 1000)).toBe("12 months ago");
    expect(relTime("no date")).toBeNull();
    expect(relTime()).toBeNull();
  });

  it.each([
    [-5, "just now"],
    [59, "just now"],
    [60, "1m ago"],
    [3 * 3600, "3h ago"],
    [29 * 86_400, "29d ago"],
    [362 * 86_400, "12mo ago"],
    [800 * 86_400, "2y ago"],
  ])("%i seconds is %s", (sec, label) => {
    expect(shortAge(Date.now() - sec * 1000)).toBe(label);
  });
});

describe("base-1024 sizes", () => {
  it.each([
    [512, "512 B"],
    [1536, "1.5 KB"],
    [2.5 * 1024 ** 2, "2.5 MB"],
    [3 * 1024 ** 3, "3.0 GB"],
  ])("%i bytes is %s", (n, label) => {
    expect(fmtBytesBinary(n, 1)).toBe(label);
  });
});

describe("code palette", () => {
  it("a choice in Agent settings replaces the per-theme one", () => {
    setCodeTheme("dark", "mono");
    expect(getSyntaxTheme()).toBe("mono");
    setSyntaxTheme("vivid");
    expect(getCodeTheme("dark")).toBe("vivid");
    expect(getCodeTheme("light")).toBe("vivid");
  });
});

describe("loading a saved Flow", () => {
  it("keeps a long card prompt", () => {
    const long = "x".repeat(9000);
    const flow = parseWorkflow({
      id: 1,
      name: "f",
      graph_json: JSON.stringify({ edges: [], cards: [
        {
          id: "a",
          name: "a",
          preset: "p",
          prompt: "p",
          nodeConfig: { synthPrompt: long, branchPrompts: [long] },
        },
      ] }),
    } as unknown as Parameters<typeof parseWorkflow>[0]);
    expect(flow.graph.cards[0].nodeConfig?.synthPrompt).toHaveLength(9000);
    expect(flow.graph.cards[0].nodeConfig?.branchPrompts?.[0]).toHaveLength(9000);
  });
});
