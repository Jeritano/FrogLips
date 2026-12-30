import { formatSizeParen as formatSize } from "../../lib/format";
import { suggestSmallerModel } from "../../lib/hardware-profile";
import type { AllModels, HardwareProfile, ModelEntry } from "../../types";
import type { BackendGaveUp } from "./useModelRun";

interface Props {
  gaveUp: BackendGaveUp;
  models: AllModels;
  profile: HardwareProfile | null;
  busy: boolean;
  onDismiss: () => void;
  onRetry: () => void;
  onStartSmaller: (entry: ModelEntry) => void;
}

/** What to do after a model kept crashing: try it again, or a smaller one. */
export function RecoveryPanel({
  gaveUp,
  models,
  profile,
  busy,
  onDismiss,
  onRetry,
  onStartSmaller,
}: Props) {
  // The largest installed model that comfortably fits this Mac and is smaller
  // than the one that failed (a likely OOM/too-big cause). Null when nothing
  // better fits.
  const smaller = suggestSmallerModel(
    gaveUp.model,
    [...models.mlx, ...models.ollama],
    profile,
  );

  return (
    <div className="backend-recovery" role="alert">
      <div className="backend-recovery-head">
        <strong>
          {gaveUp.attempts === 0 ? (
            <>
              {gaveUp.model} ({gaveUp.backend}) could not be started.
            </>
          ) : (
            <>
              {gaveUp.model} ({gaveUp.backend}) kept crashing — auto-restart
              gave up after {gaveUp.attempts}{" "}
              {gaveUp.attempts === 1 ? "attempt" : "attempts"}.
            </>
          )}
        </strong>
        <button
          type="button"
          className="backend-recovery-dismiss"
          aria-label="Dismiss"
          onClick={onDismiss}
        >
          ✕
        </button>
      </div>
      <div className="backend-recovery-actions">
        <button
          type="button"
          className="start-btn"
          disabled={busy}
          onClick={onRetry}
        >
          Retry {gaveUp.model}
        </button>
        {smaller && (
          <button
            type="button"
            disabled={busy}
            title={`Switch to a model that fits this Mac comfortably (${formatSize(
              smaller.size_bytes,
            ).trim()})`}
            onClick={() => onStartSmaller(smaller)}
          >
            Try smaller: {smaller.id}
          </button>
        )}
      </div>
      <p className="backend-recovery-hint">
        {gaveUp.attempts === 0
          ? gaveUp.stderr_tail
          : smaller
            ? "The model likely needs more memory than this Mac can give it. Try the smaller model above, or lower its context window."
            : "The model likely needs more memory than this Mac can give it, or its files are incomplete. Try re-downloading it or picking a smaller model."}
      </p>
      {gaveUp.attempts > 0 && gaveUp.stderr_tail.trim() && (
        <details className="backend-recovery-log">
          <summary>Show the last backend log lines</summary>
          <pre>{gaveUp.stderr_tail}</pre>
        </details>
      )}
    </div>
  );
}
