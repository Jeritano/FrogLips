import { useEffect, useSyncExternalStore } from "react";
import type { ServerStatus } from "../types";
import { localityVersion, onLocalityChange } from "../lib/model-locality";
import { resolveModelLocality } from "../lib/model-locality-resolve";

/**
 * Re-renders the caller whenever an answer about where a model runs changes,
 * and, given the active status, asks where its model runs whenever it changes.
 */
export function useModelLocality(status?: ServerStatus | null): number {
  const backend = status?.backend ?? null;
  const model = status?.model ?? null;
  useEffect(() => {
    if (model) void resolveModelLocality(backend, model);
  }, [backend, model]);
  return useSyncExternalStore(onLocalityChange, localityVersion);
}
