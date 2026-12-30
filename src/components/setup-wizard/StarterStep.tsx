import { Check } from "lucide-react";
import { recommendStarter } from "../../lib/hardware-recommend";
import { classify, fmtGb, type HeadroomTier } from "../../lib/hardware-profile";
import type { OllamaPullProgress } from "../../types";
import { HardwareWarningBanner } from "../HardwareWarningBanner";
import { orderForRam, type StarterModel } from "./starters";
import type { StarterDownload } from "./useStarterDownload";

// Bytes-per-GiB for synthesizing a `size_bytes` from a starter's approxGb so
// the shared `classify()` (and thus HardwareWarningBanner) agrees with the
// model picker's verdict.
const GIB = 1024 * 1024 * 1024;

interface Props {
  /** Starters the backends on this Mac can download. */
  starters: StarterModel[];
  /** Total RAM in GiB; null until known. */
  ramGb: number | null;
  /** A model is on disk already, so no download is needed to go on. */
  hasModel: boolean;
  download: StarterDownload;
  onBack: () => void;
  onSkip: () => void;
  onNext: () => void;
  /** Leave the wizard for the chat right away. */
  onStartChatting: () => void;
}

/** Step 2: download one small model that fits this Mac. */
export function StarterStep({
  starters,
  ramGb,
  hasModel,
  download,
  onBack,
  onSkip,
  onNext,
  onStartChatting,
}: Props) {
  const { downloading, downloadErr, downloaded, pullProgress } = download;
  const { ordered, sized } = orderForRam(starters, ramGb ?? 16);
  const { recommended, fit } = recommendStarter(ordered, ramGb ?? 16);
  return (
    <div className="setup-wizard-step" data-testid="setup-wizard-step-2">
      <h2>Pick a starter model</h2>
      <p className="setup-wizard-pitch">
        Choose one to download now. You can add more later from the model
        browser.
      </p>
      <p
        className="setup-wizard-pitch setup-wizard-coldload-note"
        data-testid="setup-wizard-coldload-note"
      >
        The first load downloads the weights (a small starter is a few GB) and
        warms the model — this can take a minute. Later loads skip the download.
      </p>

      {hasModel && (
        <button
          className="setup-wizard-fastpath"
          data-testid="setup-wizard-fastpath"
          onClick={onStartChatting}
          title="You already have a model installed — skip straight to chat"
        >
          I already have a model → start chatting
        </button>
      )}

      {starters.length === 0 && (
        <div
          className="setup-wizard-empty"
          data-testid="setup-wizard-no-backend"
        >
          No backend available — go back and install one, or skip and configure
          manually.
        </div>
      )}

      {ramGb != null && sized && (
        <p
          className="setup-wizard-pitch"
          data-testid="setup-wizard-tier-label"
        >
          Fits your {fmtGb(ramGb)} Mac:
        </p>
      )}
      <div className="setup-wizard-cards">
        {ordered.map((m) => (
          <StarterCard
            key={`${m.backend}:${m.id}`}
            model={m}
            ramGb={ramGb}
            fit={fit.get(m.id)}
            recommended={recommended?.id === m.id}
            downloading={downloading?.id === m.id}
            done={downloaded?.id === m.id}
            locked={downloading !== null}
            progress={pullProgress?.name === m.id ? pullProgress : null}
            onDownload={() => void download.download(m)}
          />
        ))}
      </div>
      {/* Each card's badge covers comfortable/tight. When even the
          recommended starter would thrash or not fit at all, say so with the
          banner the model picker uses. The user can still download. */}
      {ramGb != null && recommended && (
        <HardwareWarningBanner
          headroom={classify(
            { size_bytes: recommended.approxGb * GIB },
            { total_ram_gb: ramGb },
          )}
        />
      )}

      {downloadErr && (
        <div className="setup-wizard-error" data-testid="setup-wizard-dl-err">
          Download failed: {downloadErr}
        </div>
      )}

      <div className="setup-wizard-nav">
        <button className="setup-wizard-skip" onClick={onBack}>
          Back
        </button>
        <button
          className="setup-wizard-skip"
          onClick={onSkip}
          data-testid="setup-wizard-skip-model"
          data-setup-wizard-escape="true"
          title="Skip — add a model later from the model picker"
        >
          Skip setup
        </button>
        {/* Next works once a starter is downloaded, when there is none to
            download, or when a model is already on disk. */}
        <button
          className="setup-wizard-primary"
          onClick={onNext}
          disabled={downloaded === null && starters.length > 0 && !hasModel}
          data-testid="setup-wizard-next-2"
        >
          Next
        </button>
      </div>
    </div>
  );
}

interface CardProps {
  model: StarterModel;
  ramGb: number | null;
  fit: HeadroomTier | undefined;
  recommended: boolean;
  /** This model is being downloaded. */
  downloading: boolean;
  done: boolean;
  /** Some model is being downloaded; one runs at a time. */
  locked: boolean;
  progress: OllamaPullProgress | null;
  onDownload: () => void;
}

function StarterCard({
  model: m,
  ramGb,
  fit,
  recommended,
  downloading,
  done,
  locked,
  progress,
  onDownload,
}: CardProps) {
  return (
    <button
      className={`setup-wizard-card ${done ? "done" : ""}${recommended ? " is-recommended" : ""}`}
      data-testid={`setup-wizard-card-${m.id}`}
      onClick={() => {
        if (!downloading && !done) onDownload();
      }}
      disabled={locked}
    >
      {recommended && (
        <div className="setup-wizard-rec-ribbon">
          {ramGb ? `Recommended for your ${fmtGb(ramGb)} Mac` : "Recommended"}
        </div>
      )}
      <div className="setup-wizard-card-label">{m.label}</div>
      <div className="setup-wizard-card-meta">
        {m.size} · {m.backend}
        {fit && (
          <span className="headroom-badge" data-tier={fit}>
            {fit === "comfortable"
              ? "Fits"
              : fit === "tight"
                ? "Tight"
                : fit === "thrash"
                  ? "Heavy"
                  : "Too big"}
          </span>
        )}
      </div>
      <div className="setup-wizard-card-desc">{m.description}</div>
      {downloading && (
        <div className="setup-wizard-card-state">
          {progress ? (
            <>
              <span className="setup-wizard-dl-status">{progress.status}</span>
              {progress.percent != null && (
                <span
                  className="setup-wizard-dl-bar"
                  role="progressbar"
                  aria-valuenow={Math.round(progress.percent)}
                >
                  <span
                    className="setup-wizard-dl-fill"
                    style={{ width: `${progress.percent}%` }}
                  />
                </span>
              )}
            </>
          ) : (
            "Downloading…"
          )}
        </div>
      )}
      {done && (
        <div className="setup-wizard-card-state done">
          Downloaded <Check size={14} />
        </div>
      )}
    </button>
  );
}
