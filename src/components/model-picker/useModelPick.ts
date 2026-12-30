import { useEffect, useRef, useState } from "react";
import { useSettingsField } from "../../contexts/SettingsContext";
import type {
  AllModels,
  CustomBackend,
  ModelEntry,
  ServerStatus,
} from "../../types";

/** What the picker shows: an installed model, one of the user's own servers, or nothing. */
export interface ModelPick {
  entry: ModelEntry | null;
  custom: CustomBackend | null;
}

export const NOTHING_PICKED: ModelPick = { entry: null, custom: null };

/**
 * The model that is picked. It follows the running model, starts with the one
 * used last, goes to the model of the opened conversation, and is dropped once
 * that model is no longer installed.
 */
export function useModelPick({
  models,
  customBackends,
  status,
  desiredModel,
}: {
  models: AllModels;
  customBackends: CustomBackend[];
  status: ServerStatus | null;
  desiredModel?: string | null;
}) {
  const [pick, setPick] = useState<ModelPick>(NOTHING_PICKED);
  const { entry: selected, custom: selectedCustom } = pick;
  const lastModel = useSettingsField((s) => s?.last_model);
  const lastBackend = useSettingsField((s) => s?.last_backend);

  /** The installed model or own server with this id, if there is one. */
  function find(id: string, backend?: string | null): ModelPick | null {
    const custom = customBackends.find((b) => b.id === id);
    if (custom && (!backend || backend === "custom"))
      return { entry: null, custom };
    // A model for the built-in engine is in the MLX list too; without a named
    // backend the one used last wins.
    const found = [
      ...models.mlx,
      ...models.ollama,
      ...(models.native ?? []),
    ].filter((m) => m.id === id && (!backend || m.backend === backend));
    const entry = found.find((m) => m.backend === lastBackend) ?? found[0];
    return entry ? { entry, custom: null } : null;
  }

  // While a model is running the picker always shows it, including a model
  // started outside the picker (e.g. by a flow), so the name on screen is the
  // model that will receive the next message.
  const syncedStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (!status?.model || !status?.backend) return;
    const key = `${status.backend}:${status.model}:${status.running}`;
    const statusChanged = syncedStatusRef.current !== key;
    if ((!selected && !selectedCustom) || (status.running && statusChanged)) {
      const match = find(status.model, status.backend);
      if (match) {
        setPick(match);
        syncedStatusRef.current = key;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, models, customBackends]);

  // After a launch the picker starts with the model that was used last, so the
  // first message has a model to start.
  const triedLastRef = useRef(false);
  useEffect(() => {
    if (triedLastRef.current || !lastModel) return;
    if (selected || selectedCustom || desiredModel || status?.running) {
      triedLastRef.current = true;
      return;
    }
    const last = find(lastModel, lastBackend);
    if (!last) return; // the list may still be loading
    triedLastRef.current = true;
    setPick(last);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    lastModel,
    lastBackend,
    models,
    customBackends,
    pick,
    desiredModel,
    status?.running,
  ]);

  // Tracks the desiredModel value already restored, so a restore that can't
  // run yet (models still loading) retries once models arrive — even if
  // status.running flipped true in between.
  const appliedDesiredRef = useRef<string | null>(null);

  // Restore the model used in the currently-selected conversation. Fires
  // whenever the parent passes a new `desiredModel` (i.e. user clicked
  // another conversation in the sidebar). Skips the swap if:
  //   - desiredModel is null/empty (new chat — leave picker alone)
  //   - the model isn't installed anymore (stale config — silent fallback)
  //   - the model is already what's running/selected (no-op)
  //   - a model is currently running (don't yank under the user's feet)
  useEffect(() => {
    if (!desiredModel) {
      appliedDesiredRef.current = null;
      return;
    }
    // A fresh desiredModel resets the applied marker so the new value gets
    // its own restore attempt.
    if (appliedDesiredRef.current !== desiredModel) {
      appliedDesiredRef.current = null;
    }
    if (status?.running) return;
    if ((selected ?? selectedCustom)?.id === desiredModel) {
      appliedDesiredRef.current = desiredModel;
      return;
    }
    if (appliedDesiredRef.current === desiredModel) return;
    const match = find(desiredModel);
    if (match) {
      setPick(match);
      appliedDesiredRef.current = desiredModel;
    }
    // Not found yet = models may still be loading; leave the marker unset so
    // the effect retries when `models` populates. Stale config silently
    // keeps whatever was there once models are confirmed loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desiredModel, models, customBackends, pick, status?.running]);

  // Drop a pick whose model or server has been removed, so Start cannot launch
  // it. The running one stays on screen, and a list that failed to load says
  // nothing about what is installed.
  useEffect(() => {
    const current = selected ?? selectedCustom;
    if (!current) return;
    if (status?.running && status.model === current.id) return;
    if (selected) {
      const listError =
        selected.backend === "ollama"
          ? models.ollama_error
          : models.mlx_error;
      if (listError) return;
    }
    if (!find(current.id, selected ? selected.backend : "custom")) {
      setPick(NOTHING_PICKED);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models, customBackends, status?.running]);

  return { pick, setPick, find };
}
