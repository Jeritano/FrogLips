import { Toast } from "../components/Toast";
import type { UseConversationsResult } from "../hooks/useConversations";

/** Offers Undo for a deleted chat for the five seconds before it is gone. */
export function DeleteToast({ list }: { list: UseConversationsResult }) {
  const { pendingDelete, setPendingDelete, commitDelete, undoDelete } = list;
  if (!pendingDelete) return null;
  return (
    <Toast
      // A new one per delete, so each gets the full undo window.
      key={pendingDelete.conv.id}
      message={`Conversation "${pendingDelete.conv.title}" deleted`}
      actionLabel="Undo"
      onAction={undoDelete}
      onDismiss={() => {
        // Dismissed or timed out without an undo: delete now. After an undo
        // nothing is pending any more.
        setPendingDelete((p) => {
          if (p) {
            clearTimeout(p.timer);
            void commitDelete(p.conv.id);
          }
          return null;
        });
      }}
      durationMs={5000}
    />
  );
}
