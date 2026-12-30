import type { MemoryScope } from "../../types";

/** Which memories the list shows. */
export type ScopeFilter = "all" | MemoryScope;

export const SCOPE_LABELS: Record<MemoryScope, string> = {
  global: "Global",
  project: "Project",
  conversation: "Conversation",
};

export const SCOPE_LETTERS: Record<MemoryScope, string> = {
  global: "G",
  project: "P",
  conversation: "C",
};

/** Promote chain: conversation → project → global. */
export function nextUp(s: MemoryScope): MemoryScope | null {
  if (s === "conversation") return "project";
  if (s === "project") return "global";
  return null;
}

/** Demote chain: global → project → conversation. */
export function nextDown(s: MemoryScope): MemoryScope | null {
  if (s === "global") return "project";
  if (s === "project") return "conversation";
  return null;
}
