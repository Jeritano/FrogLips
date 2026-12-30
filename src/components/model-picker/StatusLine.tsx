import type { Headroom, HeadroomTier } from "../../lib/hardware-profile";
import { modelLocation } from "../../lib/model-locality";
import type { ServerStatus } from "../../types";
import type { Capabilities } from "./capabilities";

/** Compact label for the inline headroom badge (full verdict on hover). */
const HEADROOM_SHORT: Record<HeadroomTier, string> = {
  comfortable: "Fits",
  tight: "Tight",
  thrash: "Heavy",
  impossible: "Too big",
};

/**
 * Title-cased display name for a backend id. The raw status carries lowercase
 * backend strings ("ollama" / "mlx" / …); the status pill reads as a polished
 * product label ("Ollama", "MLX") rather than a debug token.
 */
const BACKEND_LABELS: Record<string, string> = {
  ollama: "Ollama",
  mlx: "MLX",
  native: "Built-in",
  custom: "Custom",
  openrouter: "OpenRouter",
};

function backendLabel(backend: string | null | undefined): string {
  if (!backend) return "";
  return (
    BACKEND_LABELS[backend] ??
    backend.charAt(0).toUpperCase() + backend.slice(1)
  );
}

/** Status-line note for where the running model is served from; an
 *  unplaced model is shown as unconfirmed, never as cloud or local. */
function placeSuffix(
  backend: string | null | undefined,
  model: string | null | undefined,
): string {
  switch (modelLocation(backend, model)) {
    case "remote":
      return backend === "openrouter" ? "" : " Cloud";
    case "network":
      return " · Network";
    case "unknown":
      return " · Unconfirmed location";
    case "local":
      return "";
  }
}

interface Props {
  status: ServerStatus | null;
  /** The built-in engine is loading a model. */
  nativeLoading: boolean;
  /** How the picked model fits this Mac; null when its size is not known. */
  headroom: Headroom | null;
  /** What the picked model can do; null when none is picked. */
  caps: Capabilities | null;
}

/** What the engine does now and, until it runs, what to expect of the picked
 *  model. */
export function StatusLine({ status, nativeLoading, headroom, caps }: Props) {
  return (
    <>
      <span
        className={`status-dot ${status?.running ? "on" : "off"}`}
        role="img"
        aria-label={status?.running ? "Server running" : "Server stopped"}
      />
      <span className="status-text">
        {nativeLoading
          ? "Loading · Native"
          : status?.running
            ? status.ready
              ? `${backendLabel(status.backend)}${placeSuffix(
                  status.backend,
                  status.model,
                )} · Running`
              : `Loading · ${backendLabel(status.backend)}`
            : "Stopped"}
      </span>
      {headroom?.label && !status?.running && (
        <span
          className="headroom-badge"
          data-tier={headroom.tier}
          title={`${headroom.label} — ${headroom.detail} of RAM`}
        >
          {HEADROOM_SHORT[headroom.tier]}
        </span>
      )}
      {caps && !status?.running && (
        <>
          {caps.ctx && (
            <span
              className="cap-badge"
              title={`Holds about ${caps.ctx} tokens`}
            >
              {caps.ctx} ctx
            </span>
          )}
          {caps.vision && (
            <span
              className="cap-badge"
              title="This model can accept image attachments"
            >
              Vision
            </span>
          )}
          {caps.tool !== "untested" && (
            <span
              className={`cap-badge${caps.tool === "good" ? "" : " is-caution"}`}
              title={
                caps.tool === "good"
                  ? "Reliable at tool calling — good for Agent mode & Flows"
                  : "Often mangles or skips tool calls — Agent mode may struggle"
              }
            >
              {caps.tool === "good" ? "Tools" : "Weak tools"}
            </span>
          )}
        </>
      )}
    </>
  );
}
