import { useState } from "react";
import { saveMemory } from "../../lib/memory-client";
import type { MemoryScope } from "../../types";
import type { MemoryContext } from "./useMemories";

/** The text and scope of a memory being typed, and saving it. */
export function useNewMemory(
  { workspaceRoot, conversationId }: MemoryContext,
  onSaved: () => Promise<void>,
  onError: (text: string | null) => void,
) {
  const [text, setText] = useState("");
  const [scope, setScope] = useState<MemoryScope>("global");
  const [saving, setSaving] = useState(false);

  async function save() {
    const content = text.trim();
    if (!content) return;
    if (scope === "project" && !workspaceRoot) {
      onError("Project scope needs an active workspace.");
      return;
    }
    if (scope === "conversation" && conversationId == null) {
      onError("Conversation scope needs an open chat.");
      return;
    }
    setSaving(true);
    onError(null);
    try {
      await saveMemory({
        content,
        conversationId: scope === "conversation" ? conversationId : null,
        scope,
        projectRoot: scope === "project" ? workspaceRoot : null,
        tags: "manual",
      });
      setText("");
      await onSaved();
    } catch (e) {
      onError(`Save failed: ${e}`);
    } finally {
      setSaving(false);
    }
  }

  return { text, setText, scope, setScope, saving, save };
}
