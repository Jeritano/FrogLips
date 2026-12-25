import { describe, expect, it } from "vitest";
import { localReloadWarning } from "../local-seats";

const GB = 1024 ** 3;
const seat = (model: string, gb = 5, backend = "ollama") => ({
  backend,
  model,
  sizeBytes: gb * GB,
});

describe("localReloadWarning", () => {
  it("is quiet when seats share one local model", () => {
    expect(localReloadWarning([seat("a", 60), seat("a", 60)], 16)).toBeNull();
  });
  it("is quiet when different local models fit together", () => {
    expect(localReloadWarning([seat("a", 5), seat("b", 27)], 128)).toBeNull();
  });
  it("is quiet about cloud models and sizes it does not know", () => {
    expect(
      localReloadWarning(
        [seat("a"), seat("k:cloud"), seat("x", 1, "openrouter")],
        8,
      ),
    ).toBeNull();
    expect(
      localReloadWarning([seat("a"), { backend: "ollama", model: "b" }], 8),
    ).toBeNull();
    expect(localReloadWarning([seat("a"), seat("b")], undefined)).toBeNull();
  });
  it("warns when they do not fit, or are more than Ollama keeps loaded", () => {
    expect(localReloadWarning([seat("a", 20), seat("b", 20)], 32)).toMatch(
      /GB together/,
    );
    expect(
      localReloadWarning(
        ["a", "b", "c", "d"].map((m) => seat(m, 1)),
        128,
      ),
    ).toMatch(/4 different local models/);
  });
});
