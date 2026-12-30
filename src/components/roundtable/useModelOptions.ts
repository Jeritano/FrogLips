import { useEffect, useMemo, useState } from "react";
import { useSettingsGetter } from "../../contexts/SettingsContext";
import { api } from "../../lib/tauri-api";
import { parsePrice, type SeatPrice } from "../../lib/roundtable/cost";
import type { SeatBackend } from "../../lib/roundtable/types";

/** A model a seat can use, whatever runs it. */
export interface ModelOption {
  key: string; // `${backend}::${model}`
  backend: SeatBackend;
  model: string;
  label: string;
  group: "OpenRouter" | "Custom backends" | "Ollama";
  price?: SeatPrice | null;
  /** Size on disk of a model on this Mac. */
  sizeBytes?: number;
}

// The last list, reused for 30 s so going back and forth between pages does not
// ask OpenRouter again, while a change in Settings still shows up soon.
let cachedOptions: ModelOption[] | null = null;
let cachedOptionsAt = 0;
const OPTIONS_TTL_MS = 30 * 1000;

/** The models to pick from: custom backends, OpenRouter and Ollama. */
export function useModelOptions() {
  const getSettings = useSettingsGetter();
  const [options, setOptions] = useState<ModelOption[]>(
    () => cachedOptions ?? [],
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (cachedOptions && Date.now() - cachedOptionsAt < OPTIONS_TTL_MS) {
      setOptions(cachedOptions);
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);
      const opts: ModelOption[] = [];
      try {
        const settings = await getSettings().catch(() => null);
        for (const b of settings?.custom_backends ?? []) {
          opts.push({
            key: `custom::${b.id}`,
            backend: "custom",
            model: b.id,
            label: `${b.name} (${b.model})`,
            group: "Custom backends",
          });
        }
        const hasOr = await api.openrouterHasKey().catch(() => false);
        if (hasOr) {
          const ors = await api.openrouterListModels().catch(() => []);
          for (const m of ors) {
            opts.push({
              key: `openrouter::${m.id}`,
              backend: "openrouter",
              model: m.id,
              label: m.name || m.id,
              group: "OpenRouter",
              price: {
                inPerToken: parsePrice(m.prompt_price),
                outPerToken: parsePrice(m.completion_price),
              },
            });
          }
        }
        const all = await api.listAllModels().catch(() => null);
        for (const e of all?.ollama ?? []) {
          opts.push({
            key: `ollama::${e.id}`,
            backend: "ollama",
            model: e.id,
            label: e.id,
            group: "Ollama",
            sizeBytes: e.size_bytes,
          });
        }
        if (!cancelled) {
          // An empty list is not kept: after a brief failure it would hold the
          // picker empty for the whole 30 s.
          if (opts.length > 0) {
            cachedOptions = opts;
            cachedOptionsAt = Date.now();
          }
          setOptions(opts);
          setError(
            opts.length > 0
              ? null
              : "No cloud or Ollama models found. Add a custom backend in Settings → Backends, or an OpenRouter key under OpenRouter (cloud) in the model library.",
          );
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getSettings]);

  const optionByKey = useMemo(() => {
    const m = new Map<string, ModelOption>();
    for (const o of options) m.set(o.key, o);
    return m;
  }, [options]);

  const groups = useMemo(() => {
    const g: Record<string, ModelOption[]> = {};
    for (const o of options) (g[o.group] ??= []).push(o);
    return g;
  }, [options]);

  return { optionByKey, groups, loading, error };
}

export type ModelOptions = ReturnType<typeof useModelOptions>;
