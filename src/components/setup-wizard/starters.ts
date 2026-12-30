/** The models the wizard offers to download, and which of them lead on a Mac. */
import type { BackendKey, BackendProbe } from "./useBackendProbes";

/** RAM bucket a starter is sized for — drives which group leads on this Mac. */
type RamTier = "small" | "mid" | "large" | "flagship";

/** Map detected total RAM (GiB) to the starter tier this machine should lead with. */
function ramTier(totalGb: number): RamTier {
  if (totalGb <= 16) return "small";
  if (totalGb <= 36) return "mid";
  if (totalGb <= 64) return "large";
  return "flagship";
}

export interface StarterModel {
  id: string;
  label: string;
  size: string;
  /** Approximate resident size in GiB — drives the hardware-fit recommendation. */
  approxGb: number;
  description: string;
  /** Which Tauri pull command to invoke. */
  pull: "ollama" | "hf";
  /** Which backend this model is intended for (used to set last_backend on download). */
  backend: BackendKey;
  /** RAM bucket this starter is sized for (see `ramTier`). */
  tier: RamTier;
}

// Kept here, not in Rust, so the list can change without a native rebuild.
//
// Each entry carries the RAM `tier` it is sized for; the list leads with the
// tier that matches this Mac. Ids are reused verbatim from the model library's
// curated catalog: never invent ids here.
const STARTER_MODELS_BY_BACKEND: Record<BackendKey, StarterModel[]> = {
  native: [
    {
      // The native backend is mistralrs + candle, which loads STANDARD HF
      // transformers checkpoints (safetensors + config.json). An `mlx-community/*-4bit` id is
      // MLX-format — candle can't load it and the loader may panic
      // (`todo!()` on an unsupported quant). Use a small, ungated,
      // standard-format instruct repo the loader actually handles. Qwen2.5
      // 1.5B Instruct: ~3 GB fp16, no HF login required, Qwen2 arch is
      // first-class in mistralrs. Downloads + warms IN-PROCESS via
      // nativeLoadModel — no `hf` CLI needed (a zero-install Mac has none).
      id: "Qwen/Qwen2.5-1.5B-Instruct",
      label: "Qwen2.5 1.5B Instruct",
      size: "~3 GB",
      approxGb: 3,
      description: "Small, fast, general-purpose. Runs fully in-app — no install.",
      pull: "hf",
      backend: "native",
      tier: "small",
    },
  ],
  mlx: [
    {
      id: "mlx-community/Llama-3.2-3B-Instruct-4bit",
      label: "Llama 3.2 3B (4-bit)",
      size: "~2 GB",
      approxGb: 2,
      description: "Small, fast, general-purpose. Default starter pick.",
      pull: "hf",
      backend: "mlx",
      tier: "small",
    },
  ],
  ollama: [
    {
      id: "llama3.2:3b",
      label: "Llama 3.2 3B",
      size: "~2 GB",
      approxGb: 2,
      description: "Small, fast, general-purpose. Default starter pick.",
      pull: "ollama",
      backend: "ollama",
      tier: "small",
    },
    {
      id: "qwen2.5-coder:7b",
      label: "Qwen2.5 Coder 7B",
      size: "~4 GB",
      approxGb: 4.7,
      description: "Larger, code-tuned. Pick this for programming help.",
      pull: "ollama",
      backend: "ollama",
      tier: "small",
    },
    {
      id: "qwen3:14b",
      label: "Qwen3 14B",
      size: "~9 GB",
      approxGb: 9,
      description: "Capable mid-size Qwen3, strong all-rounder.",
      pull: "ollama",
      backend: "ollama",
      tier: "mid",
    },
    {
      id: "qwen2.5-coder:14b",
      label: "Qwen2.5 Coder 14B",
      size: "~9 GB",
      approxGb: 9,
      description: "Mid-size coder. Pick this for programming help.",
      pull: "ollama",
      backend: "ollama",
      tier: "mid",
    },
    {
      id: "qwen3:32b",
      label: "Qwen3 32B",
      size: "~20 GB",
      approxGb: 20,
      description: "Dense Qwen3 flagship, excellent reasoning.",
      pull: "ollama",
      backend: "ollama",
      tier: "large",
    },
    {
      id: "qwen2.5-coder:32b",
      label: "Qwen2.5 Coder 32B",
      size: "~20 GB",
      approxGb: 20,
      description:
        "Strong code-focused Qwen2.5. Pick this for programming help.",
      pull: "ollama",
      backend: "ollama",
      tier: "large",
    },
    {
      id: "llama3.3:70b",
      label: "Llama 3.3 70B",
      size: "~43 GB",
      approxGb: 43,
      description: "Meta's best open chat model. Needs serious headroom.",
      pull: "ollama",
      backend: "ollama",
      tier: "flagship",
    },
    {
      id: "qwen3-coder:30b",
      label: "Qwen3 Coder 30B",
      size: "~18 GB",
      approxGb: 18,
      description: "Alibaba's top coding model with thinking mode.",
      pull: "ollama",
      backend: "ollama",
      tier: "flagship",
    },
  ],
};

/** Every starter that can be downloaded with the backends found on this Mac. */
export function availableStarters(probes: BackendProbe[]): StarterModel[] {
  const out: StarterModel[] = [];
  for (const p of probes) {
    if (p.available) {
      out.push(...STARTER_MODELS_BY_BACKEND[p.key]);
    }
  }
  return out;
}

/**
 * Starters sized for this Mac's RAM first (small ≤16, mid ≤36, large ≤64,
 * flagship above), then everything else, so one can still go bigger or
 * smaller. `sized` is false when none matches the tier (a built-in-only list,
 * for example); the catalog order is kept then.
 */
export function orderForRam(starters: StarterModel[], totalGb: number) {
  const machineTier = ramTier(totalGb);
  const lead = starters.filter((m) => m.tier === machineTier);
  const ordered =
    lead.length > 0
      ? [...lead, ...starters.filter((m) => m.tier !== machineTier)]
      : starters;
  return { ordered, sized: lead.length > 0 };
}
