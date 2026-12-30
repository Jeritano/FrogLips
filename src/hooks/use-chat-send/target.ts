import type { RouteDecision } from "../../lib/chat-router";
import { privateContextAllowed } from "../../lib/cloud-sharing";
import { logDiag } from "../../lib/diagnostics";
import {
  cloudProviderLabel,
  isCloudModel,
  mayRunOnThisMac,
  modelPlacePhrase,
} from "../../lib/model-locality";
import { resolveModelLocality } from "../../lib/model-locality-resolve";
import type { ChatSendConfig, CloudSendRequest, CurrentSend } from "./types";

/** The model that answers one send. */
export interface SendTarget {
  model: string;
  backend: string;
  /** The role of the route that led to it. */
  preset: string | null;
}

/** What earlier sends settled, kept while the window is open. */
export interface RouteMemory {
  /** Per conversation, the route in use: the classifier leans towards it so
   *  the model does not change from turn to turn. */
  sticky: Map<number, string | null>;
  /** Conversation + cloud target pairs the user already agreed to route to. */
  cloudApproved: Set<string>;
}

/** Conversations remembered in {@link RouteMemory.sticky}. */
const MAX_STICKY = 256;

/** What a send to a cloud model carries, for the confirmation copy. */
function cloudIncludes(): string[] {
  const a = privateContextAllowed(true);
  const out = ["your message", "this conversation's earlier messages"];
  if (a.profile) out.push("your About You profile");
  if (a.memories) out.push("recalled memories");
  if (a.documents) out.push("indexed document excerpts");
  return out;
}

/**
 * Apply the route `decision`: maybe another model, backend and role for this
 * turn, else the active model. Asks the user before a message that may have
 * stayed on this Mac goes to the cloud. Null = do not send.
 */
export async function chooseTarget(
  send: CurrentSend,
  decision: RouteDecision | null,
  memory: RouteMemory,
  ui: Pick<ChatSendConfig, "confirmCloudSend" | "onRouted" | "setErr">,
): Promise<SendTarget | null> {
  const { status, ctrl, conv, isShown } = send;
  const active: SendTarget = {
    model: status.model,
    backend: status.backend ?? "ollama",
    preset: null,
  };
  // Learn where the models run before deciding what may leave this Mac.
  await resolveModelLocality(status.backend, status.model);
  const activeIsCloud = isCloudModel(status.backend, status.model);
  const activeMayBeLocal = mayRunOnThisMac(status.backend, status.model);
  if (!decision || ctrl.signal.aborted) {
    if (isShown()) ui.onRouted?.(null);
    return active;
  }

  const askCloud = async (
    reason: CloudSendRequest["reason"],
    backend: string | null,
    model: string,
  ): Promise<boolean> =>
    (await ui
      .confirmCloudSend?.({
        reason,
        routeLabel: decision.label,
        model,
        provider: cloudProviderLabel(backend, model),
        place: modelPlacePhrase(backend, model),
        includes: cloudIncludes(),
      })
      .catch(() => false)) ?? false;

  // Ollama loads on demand and custom/openrouter are remote, so those swap
  // freely. mlx/native cannot change models without loading one first, so they
  // count only when that engine runs that model now (both can list the same one).
  const loadFree =
    decision.backend === "ollama" ||
    decision.backend === "custom" ||
    decision.backend === "openrouter";
  await resolveModelLocality(decision.backend, decision.model);
  const routeIsCloud = isCloudModel(decision.backend, decision.model);
  const sameTarget =
    decision.model === status.model && decision.backend === active.backend;
  let honor = loadFree || sameTarget;
  if (honor && routeIsCloud && activeMayBeLocal && !sameTarget) {
    // A conversation that may have stayed on this Mac moves to the cloud only
    // after the user agrees, once per conversation and model.
    const key = `${conv.id}\u0000${decision.backend}\u0000${decision.model}`;
    if (!memory.cloudApproved.has(key)) {
      const ok = await askCloud("route", decision.backend, decision.model);
      if (ctrl.signal.aborted) return null;
      if (ok) memory.cloudApproved.add(key);
      else honor = false;
    }
  } else if (!honor && activeIsCloud && !routeIsCloud) {
    // A local route matched but its model is not loaded, and the active model
    // may run off this Mac. Never fall back to it silently.
    const ok = await askCloud(
      "local-route-unavailable",
      status.backend,
      status.model,
    );
    if (ctrl.signal.aborted) return null;
    if (!ok) {
      if (isShown()) {
        ui.onRouted?.(null);
        ui.setErr(
          `Not sent: this message matched the local route "${decision.label}" (${decision.model}), but that model isn't loaded and the active model ${modelPlacePhrase(status.backend, status.model)}. Load ${decision.model}, then resend.`,
        );
      }
      return null;
    }
  }
  if (!honor) {
    logDiag({
      level: "info",
      source: "chat-router",
      message: `route "${decision.label}" not taken; keeping active model`,
    });
    if (isShown()) ui.onRouted?.(null);
    return active;
  }
  // Drop the oldest conversation so that a long session cannot grow the map
  // without end.
  if (memory.sticky.size >= MAX_STICKY && !memory.sticky.has(conv.id)) {
    const oldest = memory.sticky.keys().next().value;
    if (oldest !== undefined) memory.sticky.delete(oldest);
  }
  memory.sticky.set(conv.id, decision.routeId);
  if (isShown()) ui.onRouted?.(decision);
  return {
    model: decision.model,
    backend: decision.backend,
    preset: decision.preset,
  };
}
