import type { CloudShareKind } from "../../lib/cloud-sharing";

/** The private context that can be shared with cloud models, one switch each. */
export const SHARE_ROWS: Array<{ kind: CloudShareKind; label: string }> = [
  { kind: "profile", label: "About You profile" },
  { kind: "memories", label: "Recalled memories" },
  { kind: "documents", label: "Indexed document excerpts" },
];

/** Which of them are switched on. */
export type ShareState = Record<CloudShareKind, boolean>;
