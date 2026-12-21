import { describe, expect, it, vi } from "vitest";

/* ── Mock the tauri-api before importing dispatch/tools. ──────────────── */

const { ragSearchSpy } = vi.hoisted(() => {
  return {
    ragSearchSpy: vi.fn(
      async (corpus: string, query: string, topK?: number) => {
        void topK;
        return [
          {
            path: "src/foo.ts",
            snippet: `match for ${query} in ${corpus}`,
            score: 0.87,
            start_byte: 0,
            end_byte: 12,
          },
        ];
      },
    ),
  };
});

vi.mock("../../tauri-api", () => {
  return {
    api: {
      ragSearch: ragSearchSpy,
      // Other api members are not used by these tests; provide no-op stubs
      // for any incidental imports.
    },
  };
});

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  },
});

import { executeTool, agentRagSearch } from "../dispatch";
import { TOOLS } from "../tools";
import { registerRemoteOllamaModels } from "../../model-locality";

const LOCAL_RUN = { backend: "ollama", model: "llama3:8b" };
// The model list reported it as running on this Mac.
registerRemoteOllamaModels([{ id: LOCAL_RUN.model, remote: false }]);

describe("search_project_knowledge tool", () => {
  it("appears in the TOOLS registry with required parameters", () => {
    const tool = TOOLS.find(
      (t) => t.function.name === "search_project_knowledge",
    );
    expect(tool).toBeDefined();
    expect(tool?.function.parameters).toMatchObject({
      type: "object",
      required: ["corpus_name", "query"],
    });
  });

  it("dispatches to api.ragSearch with corpus + query + top_k", async () => {
    ragSearchSpy.mockClear();
    const out = await executeTool(
      "search_project_knowledge",
      { corpus_name: "my-proj", query: "kernel boot", top_k: 3 },
      LOCAL_RUN,
    );
    expect(ragSearchSpy).toHaveBeenCalledWith("my-proj", "kernel boot", 3);
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(true);
    expect(Array.isArray(parsed.hits)).toBe(true);
    expect(parsed.hits[0].path).toBe("src/foo.ts");
    expect(parsed.hits[0].score).toBeGreaterThan(0);
  });

  it("defaults top_k to undefined when not provided", async () => {
    ragSearchSpy.mockClear();
    await executeTool(
      "search_project_knowledge",
      { corpus_name: "c", query: "q" },
      LOCAL_RUN,
    );
    expect(ragSearchSpy).toHaveBeenCalledWith("c", "q", undefined);
  });

  it("returns no excerpts to a cloud model unless document sharing is on", async () => {
    ragSearchSpy.mockClear();
    localStorage.removeItem("froglips.cloudShare.documents");
    const cloud = { backend: "ollama", model: "gpt-oss:120b-cloud" };
    const out = JSON.parse(
      await executeTool(
        "search_project_knowledge",
        { corpus_name: "c", query: "q" },
        cloud,
      ),
    );
    expect(out.ok).toBe(false);
    expect(out.kind).toBe("not_shared");
    expect(ragSearchSpy).not.toHaveBeenCalled();

    localStorage.setItem("froglips.cloudShare.documents", "1");
    const shared = JSON.parse(
      await executeTool(
        "search_project_knowledge",
        { corpus_name: "c", query: "q" },
        cloud,
      ),
    );
    localStorage.removeItem("froglips.cloudShare.documents");
    expect(shared.ok).toBe(true);
    expect(ragSearchSpy).toHaveBeenCalledTimes(1);
  });

  it("treats a run with no model named as an unknown (cloud) target", async () => {
    ragSearchSpy.mockClear();
    const out = JSON.parse(
      await executeTool("search_project_knowledge", { corpus_name: "c", query: "q" }),
    );
    expect(out.kind).toBe("not_shared");
    expect(ragSearchSpy).not.toHaveBeenCalled();
  });

  it("agentRagSearch helper is exported", async () => {
    ragSearchSpy.mockClear();
    const hits = await agentRagSearch("c", "q", 7);
    expect(ragSearchSpy).toHaveBeenCalledWith("c", "q", 7);
    expect(hits).toHaveLength(1);
  });
});
