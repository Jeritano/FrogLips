/* ── What private context may accompany a message to a cloud model ──────────
 *
 * The About You profile, recalled memories and indexed-document excerpts are
 * added to a send (or returned by an agent tool) only when the target model
 * runs on this Mac, or when the user switched the matching toggle on. All
 * three default to OFF. Stored per machine (like the other chat toggles),
 * never synced.
 */

import { isCloudModel } from "./model-locality";

export type CloudShareKind = "profile" | "memories" | "documents";

const KEYS: Record<CloudShareKind, string> = {
  profile: "froglips.cloudShare.profile",
  memories: "froglips.cloudShare.memories",
  documents: "froglips.cloudShare.documents",
};

export function getCloudShare(kind: CloudShareKind): boolean {
  try {
    return localStorage.getItem(KEYS[kind]) === "1";
  } catch {
    return false;
  }
}

export function setCloudShare(kind: CloudShareKind, on: boolean): void {
  try {
    localStorage.setItem(KEYS[kind], on ? "1" : "0");
  } catch {
    /* storage unavailable: the default (not shared) stays in force */
  }
}

/** Which private context blocks may be attached for a target. */
export function privateContextAllowed(targetIsCloud: boolean): {
  profile: boolean;
  memories: boolean;
  documents: boolean;
} {
  if (!targetIsCloud) return { profile: true, memories: true, documents: true };
  return {
    profile: getCloudShare("profile"),
    memories: getCloudShare("memories"),
    documents: getCloudShare("documents"),
  };
}

/** {@link privateContextAllowed} for a backend/model pair; an unnamed model
 *  is an unknown target and is treated as cloud. */
export function privateContextAllowedFor(
  backend: string | null | undefined,
  model: string | null | undefined,
): { profile: boolean; memories: boolean; documents: boolean } {
  return privateContextAllowed(!model || isCloudModel(backend ?? "ollama", model));
}

/** Tool result returned when a sharing switch keeps private context local. */
export function notSharedResult(kind: "memories" | "documents"): string {
  const what =
    kind === "memories" ? "recalled memories" : "indexed document excerpts";
  return JSON.stringify({
    ok: false,
    kind: "not_shared",
    message: `This model runs off this Mac and the user has not allowed sending ${what} to it. Continue without them, and tell the user they can switch this on in Privacy & safety → Sharing with cloud models.`,
  });
}
