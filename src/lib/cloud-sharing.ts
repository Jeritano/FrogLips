/* ── What private context may accompany a message to a cloud model ──────────
 *
 * The About You profile, recalled memories and indexed-document excerpts are
 * added to a send only when the target model runs on this Mac, or when the
 * user switched the matching toggle on. All three default to OFF. Stored per
 * machine (like the other chat toggles), never synced.
 */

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
