/* The change an `agent_undo` call would revert, looked up before its approval
 * is shown so the approval can name it. The native side reverts that entry
 * only, and nothing when a newer change was recorded since. */

import { api } from "../tauri-api";
import type { UndoTarget } from "./types";

export type UndoLookup =
  | { ok: true; target: UndoTarget }
  | { ok: false; message: string };

/** The newest undo entry, or why there is nothing to undo. */
export async function lookUpUndoTarget(): Promise<UndoLookup> {
  try {
    const top = (await api.agentListUndo())[0];
    if (!top) {
      return { ok: false, message: "There is no recorded agent file change to undo." };
    }
    return {
      ok: true,
      target: {
        id: top.id,
        path: top.path,
        kind: top.kind,
        ...(top.moved_from ? { moved_from: top.moved_from } : {}),
        was_absent: top.was_absent,
        folder: top.folder,
      },
    };
  } catch (e) {
    return {
      ok: false,
      message: `The undo list could not be read: ${String((e as { message?: unknown } | null)?.message ?? e)}`,
    };
  }
}

/** What undoing `t` does, in one line. */
export function describeUndo(t: UndoTarget): string {
  if (t.moved_from) return `Moves ${t.path} back to ${t.moved_from}, undoing ${t.kind}`;
  if (t.was_absent) return `Deletes ${t.path}, which ${t.kind} created`;
  if (t.folder) return `Puts the folder ${t.path} back as it was before ${t.kind}`;
  return `Puts ${t.path} back as it was before ${t.kind}`;
}
