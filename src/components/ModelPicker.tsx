import { lazy, Suspense, useEffect, useState } from "react";
import { useSettingsField } from "../contexts/SettingsContext";
import { useHardwareProfile } from "../hooks/useHardwareProfile";
import { useModelLocality } from "../hooks/useModelLocality";
import type { ServerStatus } from "../types";
import { HardwareWarningBanner } from "./HardwareWarningBanner";
import { ModelOptionsPicker } from "./ModelOptionsPicker";
import { capabilitiesOf, useCapabilityAnswers } from "./model-picker/capabilities";
import { ModelSelect } from "./model-picker/ModelSelect";
import { RecoveryPanel } from "./model-picker/RecoveryPanel";
import { readyStatus } from "./model-picker/status";
import { StatusLine } from "./model-picker/StatusLine";
import { useModelList } from "./model-picker/useModelList";
import { NOTHING_PICKED, useModelPick } from "./model-picker/useModelPick";
import { useModelRun } from "./model-picker/useModelRun";

// ModelBrowser bundles several large tabs (HF, GGUF, OpenRouter) plus their
// data fetchers. Lazy-load so the picker shell stays in the first-paint chunk and
// the browser only downloads when the user opens "Browse & download models".
const ModelBrowser = lazy(() =>
  import("./ModelBrowser").then((m) => ({ default: m.ModelBrowser })),
);

interface Props {
  status: ServerStatus | null;
  onStatusChange: (s: ServerStatus) => void;
  /**
   * The model that was used in the currently-selected conversation. When the
   * user picks an old conversation we restore that model in the dropdown so
   * the next message goes to the same backend they had last time. If the
   * model is no longer installed we silently fall back (no-op).
   */
  desiredModel?: string | null;
  /**
   * Self-healing send: registers an imperative "start whatever
   * is selected" handle with the parent so the composer can warm the model
   * on first send instead of sitting disabled behind the Start ceremony.
   * Resolves true when the backend came up.
   */
  exposeStart?: (fn: () => Promise<boolean>) => void;
}

/**
 * The model in use: the dropdown, Start and Stop, how the engine is doing, and
 * the way into the model library.
 */
export function ModelPicker({
  status,
  onStatusChange,
  desiredModel,
  exposeStart,
}: Props) {
  // Cloud badges follow where each model runs.
  useModelLocality();
  const [browserOpen, setBrowserOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const customBackends = useSettingsField((s) => s?.custom_backends ?? []);
  // Classifies the picked model against this Mac's RAM, for an honest "fits /
  // tight / too big" verdict BEFORE Start.
  const { headroomFor, profile } = useHardwareProfile();

  const { models, loadModels } = useModelList(setErr);
  const { pick, setPick, find } = useModelPick({
    models,
    customBackends,
    status,
    desiredModel,
  });
  const { entry: selected, custom: selectedCustom } = pick;
  useCapabilityAnswers(models, selectedCustom);
  const run = useModelRun({
    status,
    onStatusChange,
    pick,
    setPick,
    find,
    onError: setErr,
    // It may have been downloaded for this load, so list it now.
    onNativeLoaded: () => void loadModels(true),
  });

  const { busy, gaveUp } = run;

  // Hand the parent a fresh start handle every render so the closure always
  // sees the current selection (self-healing send).
  useEffect(() => {
    exposeStart?.(() => run.start());
  });

  function choose(id: string, backend: string) {
    const next = find(id, backend);
    setPick(next ?? NOTHING_PICKED);
    // Picking a different model while one runs swaps it in place — no Stop
    // ceremony.
    const nextId = (next?.entry ?? next?.custom)?.id;
    if (next && status?.running && nextId !== status.model)
      void run.liveSwitch(next);
  }

  // Cloud and custom models have no size, so no verdict.
  const headroom = selected ? headroomFor(selected) : null;
  const caps = selected
    ? capabilitiesOf(selected.backend, selected.id)
    : selectedCustom
      ? capabilitiesOf("custom", selectedCustom.id, selectedCustom.model)
      : null;

  return (
    <>
      <div className="model-picker">
        {/* Off-screen target for the global Cmd+L shortcut (App.tsx). */}
        <button
          type="button"
          data-shortcut="open-library"
          className="sr-only-shortcut"
          tabIndex={-1}
          aria-hidden="true"
          onClick={() => setBrowserOpen(true)}
        />
        <ModelSelect
          models={models}
          customBackends={customBackends}
          pick={pick}
          disabled={busy}
          onOpen={() => void loadModels()}
          onBrowse={() => setBrowserOpen(true)}
          onChoose={choose}
        />
        {selected && (
          <ModelOptionsPicker
            backend={selected.backend}
            model={selected.id}
            running={status?.running && status.ready}
          />
        )}
        {selectedCustom && (
          <ModelOptionsPicker backend="custom" model={selectedCustom.id} />
        )}

        {status?.running ? (
          <button onClick={run.stop} disabled={busy}>
            Stop
          </button>
        ) : (
          <button
            onClick={() => void run.start()}
            disabled={busy || (!selected && !selectedCustom)}
            className="start-btn"
          >
            Start
          </button>
        )}
        <StatusLine
          status={status}
          nativeLoading={!!run.nativeLoading}
          headroom={headroom}
          caps={caps}
        />
        {err && (
          <div className="error" role="alert">
            <span>{err}</span>
            <button
              type="button"
              className="error-retry"
              onClick={() => {
                setErr(null);
                void loadModels(true);
              }}
            >
              Retry
            </button>
          </div>
        )}
      </div>

      {gaveUp && (
        <RecoveryPanel
          gaveUp={gaveUp}
          models={models}
          profile={profile}
          busy={busy}
          onDismiss={run.dismissGaveUp}
          onRetry={() => {
            const entry = find(gaveUp.model, gaveUp.backend)?.entry;
            if (entry) void run.startEntry(entry);
            else void run.start();
          }}
          onStartSmaller={(entry) => void run.startEntry(entry)}
        />
      )}

      {!status?.running && <HardwareWarningBanner headroom={headroom} />}

      {browserOpen && (
        <Suspense
          fallback={<div className="lazy-loading">Loading model browser…</div>}
        >
          <ModelBrowser
            // Always re-list on close: the user may have pulled / removed
            // models via a path that didn't fire onPulled (e.g. CLI alongside
            // the app, or a remove). Cheaper than missing freshly-installed
            // entries.
            onClose={() => {
              setBrowserOpen(false);
              void loadModels(true);
            }}
            onPulled={() => void loadModels(true)}
            onSelectOpenRouter={(modelId) => {
              // Cloud model — no local process. Activate immediately and
              // close the library; chat routes through the OpenRouter
              // built-in backend with this model.
              setBrowserOpen(false);
              onStatusChange(readyStatus(modelId, "openrouter"));
            }}
          />
        </Suspense>
      )}
    </>
  );
}
