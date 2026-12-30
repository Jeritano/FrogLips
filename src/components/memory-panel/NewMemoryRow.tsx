import type { MemoryScope } from "../../types";
import type { MemoryContext } from "./useMemories";
import type { useNewMemory } from "./useNewMemory";

/** The row to save a memory by hand. */
export function NewMemoryRow({
  draft,
  workspaceRoot,
  conversationId,
}: MemoryContext & { draft: ReturnType<typeof useNewMemory> }) {
  const { text, setText, scope, setScope, saving, save } = draft;
  const canSelectProject = !!workspaceRoot;
  const canSelectConversation = conversationId != null;

  return (
    <div className="memory-new-row">
      <input
        data-testid="memory-new-input"
        className="memory-new-input"
        placeholder="Save a memory…"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && !saving) {
            e.preventDefault();
            save();
          }
        }}
      />
      <select
        data-testid="memory-new-scope"
        className="memory-new-scope"
        value={scope}
        onChange={(e) => setScope(e.target.value as MemoryScope)}
      >
        <option value="global">G — Global</option>
        <option value="project" disabled={!canSelectProject}>
          P — Project{canSelectProject ? "" : " (set workspace)"}
        </option>
        <option value="conversation" disabled={!canSelectConversation}>
          C — Conversation{canSelectConversation ? "" : " (open a chat)"}
        </option>
      </select>
      <button
        data-testid="memory-new-save"
        className="memory-btn"
        disabled={saving || !text.trim()}
        onClick={save}
      >
        Save
      </button>
    </div>
  );
}
