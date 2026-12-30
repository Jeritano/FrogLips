import { Download, Star } from "lucide-react";
import { EmptyState } from "../EmptyState";

/** What an empty list means: nothing saved, or nothing that matches. */
export function EmptyList({
  waiting,
  filtered,
}: {
  /** It is the list of memories that wait for approval. */
  waiting: boolean;
  /** Only the memories of one scope are shown. */
  filtered: boolean;
}) {
  return waiting ? (
    <EmptyState
      icon={<Download size={24} />}
      heading="Inbox empty"
      sub="Memories awaiting your review will appear here."
      data-testid="memory-empty-pending"
    />
  ) : (
    <EmptyState
      icon={<Star size={24} />}
      heading={filtered ? "No memories at this scope" : "No memories yet"}
      sub={
        filtered
          ? "Try a different scope filter, or save a memory above."
          : "Save one above, or let memory mode capture them as you chat."
      }
      data-testid="memory-empty-active"
    />
  );
}
