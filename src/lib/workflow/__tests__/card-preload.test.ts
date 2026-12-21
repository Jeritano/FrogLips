import { beforeEach, describe, expect, it } from "vitest";
import { cardModelToStart } from "../card-preload";
import {
  __resetOllamaLocalityForTests,
  registerRemoteOllamaModels,
} from "../../model-locality";
import type { ServerStatus } from "../../../types";

const MLX_RUNNING = {
  running: true,
  backend: "mlx",
  model: "mlx-community/Qwen3-8B",
} as ServerStatus;

describe("cardModelToStart", () => {
  beforeEach(() => __resetOllamaLocalityForTests());

  it("never starts a cloud tag on a card with no backend while MLX runs", () => {
    expect(
      cardModelToStart({ model: "glm-4.6:cloud", backend: null }, MLX_RUNNING),
    ).toBeNull();
    expect(
      cardModelToStart({ model: "gpt-oss:120b-cloud", backend: null }, MLX_RUNNING),
    ).toBeNull();
  });

  it("never starts a renamed remote Ollama model", () => {
    registerRemoteOllamaModels([{ id: "team-alias:latest", remote: true }]);
    expect(
      cardModelToStart({ model: "team-alias:latest", backend: null }, MLX_RUNNING),
    ).toBeNull();
  });

  it("still starts a local MLX model for a card with no backend", () => {
    expect(
      cardModelToStart(
        { model: "mlx-community/Llama-3.2-3B", backend: null },
        MLX_RUNNING,
      ),
    ).toEqual({ model: "mlx-community/Llama-3.2-3B", backend: "mlx" });
  });

  it("does not restart a running Ollama daemon for a local tag", () => {
    const ollama = { running: true, backend: "ollama", model: "llama3:8b" } as ServerStatus;
    expect(cardModelToStart({ model: "qwen3:8b", backend: null }, ollama)).toBeNull();
  });

  it("starts an Ollama model only once it is known to run on this Mac", () => {
    const stopped = { running: false } as ServerStatus;
    expect(cardModelToStart({ model: "coder", backend: "ollama" }, stopped)).toBeNull();
    registerRemoteOllamaModels([{ id: "coder:latest", remote: false }]);
    expect(cardModelToStart({ model: "coder", backend: "ollama" }, stopped)).toEqual({
      model: "coder",
      backend: "ollama",
    });
  });
});
