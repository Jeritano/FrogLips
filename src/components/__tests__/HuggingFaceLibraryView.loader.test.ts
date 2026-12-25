import { describe, expect, it } from "vitest";
import {
  NO_FILTERS,
  extractParams,
  localGgufName,
  ollamaNameFor,
  toQuery,
} from "../hf-library/loader";
import { PARAM_LAST, PARAM_STOPS } from "../hf-library/constants";

describe("Hugging Face requests", () => {
  it("asks for the site's own list when no filter is on", () => {
    expect(toQuery(NO_FILTERS)).toMatchObject({
      search: "",
      sort: "",
      task: null,
      filter: [],
      min_params: null,
      max_params: null,
      gated: null,
    });
  });

  it("sends every filter to the site", () => {
    const q = toQuery({
      ...NO_FILTERS,
      search: " coder ",
      author: " Qwen ",
      task: "text-generation",
      libraries: ["gguf"],
      languages: ["en"],
      licenses: ["license:mit"],
      other: ["moe"],
      apps: ["ollama"],
      providers: ["together"],
      relation: "quantized",
      gated: false,
      paramMin: 3,
      paramMax: 7,
      inference: true,
      sort: "num_parameters:asc",
    });
    expect(q).toMatchObject({
      search: "coder",
      author: "Qwen",
      sort: "num_parameters",
      ascending: true,
      task: "text-generation",
      filter: ["gguf", "en", "license:mit", "moe"],
      apps: ["ollama"],
      providers: ["together"],
      relation: "quantized",
      gated: false,
      min_params: "6B",
      max_params: "32B",
      inference: true,
    });
    expect(PARAM_STOPS[PARAM_LAST]).toBe("max");
  });

  it("reads the size the site reports, else the name", () => {
    const m = (id: string, numParameters?: number) =>
      extractParams({ id, downloads: 0, likes: 0, numParameters });
    expect(m("a/b-7B", 5)).toBe(5);
    expect(m("a/Qwen3-Coder-30B-A3B")).toBe(30e9);
    expect(m("a/tiny-135M")).toBe(135e6);
    expect(m("a/model")).toBeNull();
  });

  it("names a file for Ollama only when Ollama can fetch it", () => {
    const name = (p: string, q: string | null) => ollamaNameFor("a/b", p, q);
    expect(name("m-Q4_K_M.gguf", "Q4_K_M")).toBe("hf.co/a/b:Q4_K_M");
    expect(name("Q8/m-Q8_0-00001-of-00003.gguf", "Q8_0")).toBeNull();
    expect(name("mmproj-F16.gguf", "F16")).toBeNull();
    expect(name("model.gguf", null)).toBeNull();
    expect(localGgufName("Q4/m.gguf")).toBe("Q4__m.gguf");
  });
});
