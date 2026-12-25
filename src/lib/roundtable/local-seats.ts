import { classify, estimateModelRamGb } from "../hardware-profile";
import { isOllamaCloudModel } from "../model-locality";

/** Ollama keeps at most this many models loaded unless told otherwise. */
const MAX_LOADED = 3;

interface SeatModel {
  backend?: string;
  model?: string;
  /** Size on disk; absent when Ollama did not report one. */
  sizeBytes?: number;
}

/**
 * Why the table's models on this Mac may be unloaded and loaded again between
 * turns, or null when they stay loaded together. Seats that share a model share
 * one loaded copy; cloud models take no memory here.
 */
export function localReloadWarning(
  seats: readonly SeatModel[],
  totalRamGb: number | undefined,
): string | null {
  const models = new Map<string, number>();
  for (const s of seats) {
    if (s.backend !== "ollama" || !s.model || isOllamaCloudModel(s.model))
      continue;
    models.set(s.model, s.sizeBytes ?? 0);
  }
  if (models.size < 2) return null;
  const advice =
    "so a turn may have to load its model again. Give several seats the same model to avoid it.";
  if (models.size > MAX_LOADED) {
    return `${models.size} different local models: Ollama keeps ${MAX_LOADED} loaded by default, ${advice}`;
  }
  // Nothing to judge by: say nothing rather than guess.
  if (!totalRamGb || [...models.values()].some((b) => b <= 0)) return null;
  const size_bytes = [...models.values()].reduce((a, b) => a + b, 0);
  const { tier } = classify({ size_bytes }, { total_ram_gb: totalRamGb });
  if (tier === "comfortable" || tier === "tight") return null;
  return (
    `These ${models.size} local models need about ${Math.round(estimateModelRamGb({ size_bytes }))} GB together, ` +
    `more than this Mac can keep loaded, ${advice}`
  );
}
