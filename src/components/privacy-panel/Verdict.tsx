import { useMemo } from "react";
import { Cloud, Lock } from "lucide-react";
import { loadRoutes } from "../../lib/chat-router";
import {
  cloudProviderLabel,
  isCloudModel,
  modelLocation,
  modelServiceName,
} from "../../lib/model-locality";
import type { ServerStatus } from "../../types";
import { SHARE_ROWS, type ShareState } from "./share-rows";

/** Where the active model runs and what a message to it carries. */
export function Verdict({
  open,
  status,
  share,
}: {
  open: boolean;
  status: ServerStatus | null;
  share: ShareState;
}) {
  const active = status?.running && status.model ? status : null;
  const location = active
    ? modelLocation(active.backend, active.model)
    : ("none" as const);
  const cloudRoutes = useMemo(() => {
    if (!open) return [];
    let on = false;
    try {
      on = localStorage.getItem("chat.autoRoute") === "1";
    } catch {
      on = false;
    }
    if (!on) return [];
    return loadRoutes().filter((r) => isCloudModel(r.backend, r.model));
  }, [open]);
  const isLocal = location === "local" && cloudRoutes.length === 0;
  const provider = active
    ? cloudProviderLabel(active.backend, active.model)
    : "";
  const sharedNames = SHARE_ROWS.filter((r) => share[r.kind]).map((r) =>
    r.label.toLowerCase(),
  );

  return (
    <>
      <div
        className={`privacy-trust ${isLocal || location === "none" ? "is-local" : "is-cloud"}`}
        data-testid="privacy-verdict"
      >
        {location === "none" ? (
          <>
            <Lock size={16} aria-hidden="true" />
            <span>
              <strong>No model running.</strong> No chat messages are being
              sent to a model.
              Local models (Ollama, MLX, native) keep chats on this Mac;
              cloud models send each message to their provider.
            </span>
          </>
        ) : location === "local" ? (
          <>
            <Lock size={16} aria-hidden="true" />
            <span>
              <strong>Local model active ({active?.model}).</strong> Prompts,
              files, memory and chat history are processed on this Mac. No
              accounts, no telemetry. Web tools reach the internet only when
              the agent uses them.
            </span>
          </>
        ) : (
          <>
            <Cloud size={16} aria-hidden="true" />
            <span>
              <strong>
                {location === "network"
                  ? `Model on another machine active (${active?.model} via ${provider}).`
                  : location === "unknown"
                    ? `Model not confirmed to run on this Mac (${active?.model} via ${modelServiceName(active?.backend, active?.model)}).`
                    : `Cloud model active (${active?.model} via ${provider}).`}
              </strong>{" "}
              Each message you send goes to {provider} together with this
              chat&apos;s earlier messages, attached images and any tool
              results in it.{" "}
              {sharedNames.length > 0
                ? `Also sent: ${sharedNames.join(", ")}.`
                : "Your About You profile, memories and document excerpts are not sent."}
            </span>
          </>
        )}
      </div>
      {cloudRoutes.length > 0 && (
        <p className="privacy-muted" data-testid="privacy-cloud-routes">
          Auto-route can send messages to cloud models:{" "}
          {cloudRoutes.map((r) => `${r.label} (${r.model})`).join(", ")}.
          Before a conversation that has stayed on this Mac moves to one of
          them, you are asked first.
        </p>
      )}
    </>
  );
}
