/**
 * Fixed parts of the Hugging Face model search. The long filter lists come
 * from the site (`api.hfFilterOptions`); `FALLBACK_OPTIONS` stands in when it
 * can't be read.
 */
import type { HfFilterOptions, HfOption } from "../../lib/tauri-api";

const named = (o: Record<string, string>): HfOption[] =>
  Object.entries(o).map(([id, label]) => ({ id, label }));

export const FALLBACK_OPTIONS: HfFilterOptions = {
  tasks: named({
    "text-generation": "Text Generation",
    "any-to-any": "Any-to-Any",
    "image-text-to-text": "Image-Text-to-Text",
    "text-to-image": "Text-to-Image",
    "text-to-speech": "Text-to-Speech",
    "automatic-speech-recognition": "Automatic Speech Recognition",
    "feature-extraction": "Feature Extraction",
  }),
  libraries: named({
    gguf: "GGUF",
    mlx: "MLX",
    safetensors: "Safetensors",
    transformers: "Transformers",
    diffusers: "Diffusers",
    onnx: "ONNX",
  }),
  apps: named({
    ollama: "Ollama",
    "llama.cpp": "llama.cpp",
    "mlx-lm": "MLX LM",
    lmstudio: "LM Studio",
    vllm: "vLLM",
  }),
  providers: [],
  languages: named({ en: "English" }),
  licenses: named({
    "license:apache-2.0": "apache-2.0",
    "license:mit": "mit",
  }),
  other: named({
    moe: "Mixture of Experts",
    "4-bit": "4-bit precision",
    "8-bit": "8-bit precision",
  }),
};

/** Shown first in their list: what this Mac can run, then what most people
 *  look for. The rest keeps the site's order. */
export const FIRST: Partial<Record<keyof HfFilterOptions, string[]>> = {
  tasks: [
    "text-generation",
    "image-text-to-text",
    "any-to-any",
    "text-to-image",
    "text-to-speech",
    "automatic-speech-recognition",
    "feature-extraction",
  ],
  libraries: ["gguf", "mlx", "safetensors", "transformers"],
  apps: ["ollama", "mlx-lm", "llama.cpp", "lmstudio"],
};

export const RELATIONS: HfOption[] = named({
  base: "Original",
  finetune: "Fine-tuned",
  quantized: "Quantized (smaller)",
  merge: "Merged",
  adapter: "Adapter",
});

/** Stops of the size slider. The first and last mean "no limit". */
export const PARAM_STOPS = [
  "0",
  "1B",
  "3B",
  "6B",
  "9B",
  "12B",
  "24B",
  "32B",
  "64B",
  "128B",
  "256B",
  "500B",
  "max",
] as const;
export const PARAM_LAST = PARAM_STOPS.length - 1;

/* ── Pipeline tag → chip colour ──────────────────────────────────────────── */
// Loose palette inspired by HF's pipeline badges. Anything not listed falls
// back to a neutral grey via the consumer.
export const PIPELINE_COLOR: Record<string, string> = {
  "text-generation": "#3b82f6",
  "any-to-any": "#a855f7",
  "image-text-to-text": "#ec4899",
  "image-to-text": "#f97316",
  "image-to-image": "#06b6d4",
  "text-to-image": "#ef4444",
  "text-to-video": "#d946ef",
  "text-to-speech": "#22c55e",
  "automatic-speech-recognition": "#f59e0b",
  "audio-classification": "#10b981",
  "feature-extraction": "#6b7280",
  "sentence-similarity": "#6b7280",
  "image-classification": "#0ea5e9",
  "object-detection": "#84cc16",
  "image-segmentation": "#eab308",
  "depth-estimation": "#14b8a6",
  "visual-question-answering": "#a78bfa",
  "video-text-to-text": "#f472b6",
  translation: "#60a5fa",
  summarization: "#34d399",
  "text-classification": "#fbbf24",
};

export const SORT_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Trending" },
  { value: "downloads", label: "Most downloads" },
  { value: "likes", label: "Most likes" },
  { value: "createdAt", label: "Recently created" },
  { value: "lastModified", label: "Recently updated" },
  { value: "num_parameters", label: "Largest" },
  { value: "num_parameters:asc", label: "Smallest" },
];
