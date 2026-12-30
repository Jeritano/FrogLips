import { useCallback, useRef, useState } from "react";
import { logDiag } from "../../lib/diagnostics";
import { stripHiddenChars } from "../../lib/hidden-text";
import {
  demoteMemory,
  embed,
  promoteMemory,
} from "../../lib/memory-client";
import { api } from "../../lib/tauri-api";
import type { Memory } from "../../types";

/** The folder and the chat that project and conversation memories belong to. */
export interface MemoryContext {
  workspaceRoot?: string | null;
  conversationId?: number | null;
}

/**
 * The memories of this context, the approved and the waiting ones, and what can
 * be done with one. `busy` is the id of the one that is being changed. Each
 * change reads the lists again; `onError` gets the reason one failed.
 */
export function useMemories(
  { workspaceRoot, conversationId }: MemoryContext,
  onError: (text: string | null) => void,
) {
  const [active, setActive] = useState<Memory[]>([]);
  const [pending, setPending] = useState<Memory[]>([]);
  const [busy, setBusy] = useState<number | null>(null);

  // Monotonic request id so a slower earlier refresh can't paint over a
  // newer one's results (out-of-order resolution on rapid scope changes).
  const refreshSeqRef = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      // Pass workspaceRoot + conversationId so the Rust layer applies the
      // same scope filter the search paths use: no memories of other chats or
      // other workspaces.
      const [a, p] = await Promise.all([
        api.listMemories(
          "active",
          workspaceRoot ?? null,
          conversationId ?? null,
        ),
        api.listMemories(
          "pending",
          workspaceRoot ?? null,
          conversationId ?? null,
        ),
      ]);
      if (seq !== refreshSeqRef.current) return; // superseded by a newer refresh
      setActive(a);
      setPending(p);
    } catch (err) {
      logDiag({
        level: "warn",
        source: "memory-panel",
        message: "refresh: listMemories failed — panel will show stale data",
        detail: err,
      });
    }
  }, [workspaceRoot, conversationId]);

  async function approve(id: number) {
    setBusy(id);
    onError(null);
    try {
      // Imported memories arrive without an embedding; supply one so vector
      // recall can find them (ignored when the memory already has one).
      const m = pending.find((x) => x.id === id);
      const emb = m ? await embed(stripHiddenChars(m.content)).catch(() => null) : null;
      await api.updateMemoryStatus(id, "active", emb);
      await refresh();
    } catch (e) {
      onError(`Approve failed: ${e}`);
    } finally {
      setBusy(null);
    }
  }

  async function reject(id: number) {
    setBusy(id);
    onError(null);
    try {
      await api.deleteMemory(id);
      await refresh();
    } catch (e) {
      onError(`Reject failed: ${e}`);
    } finally {
      setBusy(null);
    }
  }

  async function remove(id: number) {
    setBusy(id);
    onError(null);
    try {
      await api.deleteMemory(id);
      await refresh();
    } catch (e) {
      onError(`Delete failed: ${e}`);
    } finally {
      setBusy(null);
    }
  }

  async function promote(m: Memory) {
    setBusy(m.id);
    onError(null);
    try {
      // Promoting conversation → project requires a project_root to be
      // bound first. Use the current workspace if the memory doesn't have
      // one yet — otherwise the backend will reject the transition.
      if (m.scope === "conversation" && !m.project_root && workspaceRoot) {
        await api.memorySetContext(m.id, workspaceRoot, null);
      }
      await promoteMemory(m.id);
      await refresh();
    } catch (e) {
      onError(`Promote failed: ${e}`);
    } finally {
      setBusy(null);
    }
  }

  async function demote(m: Memory) {
    setBusy(m.id);
    onError(null);
    try {
      // Demoting global → project needs project_root; demoting project →
      // conversation needs conversation_id. Use current context as the
      // binding when the memory hasn't been bound previously.
      if (m.scope === "global" && !m.project_root && workspaceRoot) {
        await api.memorySetContext(m.id, workspaceRoot, null);
      } else if (
        m.scope === "project" &&
        !m.conversation_id &&
        conversationId != null
      ) {
        await api.memorySetContext(m.id, null, conversationId);
      }
      await demoteMemory(m.id);
      await refresh();
    } catch (e) {
      onError(`Demote failed: ${e}`);
    } finally {
      setBusy(null);
    }
  }

  return {
    active,
    pending,
    busy,
    refresh,
    approve,
    reject,
    remove,
    promote,
    demote,
  };
}
