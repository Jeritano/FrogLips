import { api } from "../../lib/tauri-api";
import { logDiag } from "../../lib/diagnostics";
import { BrandMark } from "../BrandMark";
import type { BackendProbe } from "./useBackendProbes";

// Shared product tagline — kept verbatim here, in EmptyChatLanding and in the
// README so the brand voice stays consistent.
const TAGLINE = "the local-LLM power workstation";

async function openInstallPage(url: string) {
  try {
    await api.openExternal(url);
  } catch (err) {
    logDiag({
      level: "warn",
      source: "setup-wizard",
      message: "openExternal failed in install button",
      detail: err,
    });
  }
}

interface Props {
  probes: BackendProbe[];
  onRecheck: () => void;
  onSkip: () => void;
  onNext: () => void;
}

/** Step 1: which backends are installed, and how to get the missing ones. */
export function BackendStep({ probes, onRecheck, onSkip, onNext }: Props) {
  return (
    <div className="setup-wizard-step" data-testid="setup-wizard-step-1">
      <BrandMark className="setup-wizard-brand" size={28} title="Froglips" />
      <h2>Welcome to Froglips</h2>
      <p className="setup-wizard-pitch">
        {TAGLINE.charAt(0).toUpperCase() + TAGLINE.slice(1)}: a fast local-LLM
        chat with file, shell, and web tools. Local models run entirely on your
        Mac; cloud models are optional.
      </p>
      <p className="setup-wizard-pitch">
        First, let's check which backends are already installed.
      </p>

      <table
        className="setup-wizard-table"
        data-testid="setup-wizard-probe-table"
      >
        <thead>
          <tr>
            <th>Backend</th>
            <th>Status</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {probes.map((p) => (
            <BackendRow key={p.key} probe={p} />
          ))}
        </tbody>
      </table>

      <div className="setup-wizard-nav">
        <button
          className="setup-wizard-skip"
          onClick={onSkip}
          data-testid="setup-wizard-skip-all"
          data-setup-wizard-escape="true"
        >
          Skip setup
        </button>
        <button
          className="setup-wizard-skip"
          onClick={onRecheck}
          data-testid="setup-wizard-recheck"
        >
          Check again
        </button>
        <button
          className="setup-wizard-primary"
          onClick={onNext}
          data-testid="setup-wizard-next-1"
        >
          Next: pick a model
        </button>
      </div>
    </div>
  );
}

function BackendRow({ probe: p }: { probe: BackendProbe }) {
  const install = p.installAction;
  return (
    <tr data-testid={`setup-wizard-probe-${p.key}`}>
      <td>
        <div className="setup-wizard-backend-name">
          {p.label}
          {p.lead && (
            <span
              className="setup-wizard-lead-badge"
              data-testid={`setup-wizard-lead-${p.key}`}
            >
              Start here — no install
            </span>
          )}
        </div>
        <div className="setup-wizard-backend-hint">{p.hint}</div>
      </td>
      <td>
        {p.available === undefined && (
          <span
            className="setup-wizard-status checking"
            data-testid={`setup-wizard-status-${p.key}`}
          >
            Checking…
          </span>
        )}
        {p.available === true && (
          <span
            className="setup-wizard-status available"
            data-testid={`setup-wizard-status-${p.key}`}
          >
            Available
          </span>
        )}
        {p.available === false && (
          <span
            className="setup-wizard-status unavailable"
            data-testid={`setup-wizard-status-${p.key}`}
          >
            Not detected
          </span>
        )}
      </td>
      <td>
        {p.available === true && (
          <span className="setup-wizard-action-none">Ready to use</span>
        )}
        {p.available === false && install === null && (
          <span className="setup-wizard-action-none">
            Not available on this Mac
          </span>
        )}
        {p.available === false && install?.kind === "url" && (
          <button
            className="setup-wizard-install-btn"
            onClick={() => void openInstallPage(install.url)}
          >
            Install…
          </button>
        )}
        {p.available === false && install?.kind === "inline" && (
          <code className="setup-wizard-install-inline" title={install.text}>
            {install.text}
          </code>
        )}
      </td>
    </tr>
  );
}
