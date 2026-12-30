import { ArrowDown, X } from "lucide-react";
import { VisibleText } from "./VisibleText";
import type { Memory } from "../types";

/** The memories recalled for a turn, each with hidden characters marked and
 *  buttons to demote or delete it. */
export function RecallList({
  memories,
  busyId,
  onDemote,
  onDelete,
}: {
  memories: Memory[];
  /** Id of the memory whose change is running; its buttons are inactive. */
  busyId: number | null;
  onDemote: (m: Memory) => void;
  onDelete: (m: Memory) => void;
}) {
  return (
    <ul className="recall-list" data-testid="recall-list">
      {memories.map((m) => (
        <li
          key={m.id}
          className="recall-list-item"
          data-testid={`recall-item-${m.id}`}
        >
          <span className="recall-item-text">
            <VisibleText text={m.content} />
          </span>
          <span className="recall-item-actions">
            <button
              type="button"
              className="recall-item-btn"
              disabled={busyId === m.id}
              title="Demote this memory one scope (it likely shouldn't have surfaced here)"
              aria-label="Demote recalled memory"
              data-testid={`recall-demote-${m.id}`}
              onClick={() => onDemote(m)}
            >
              <ArrowDown size={13} />
            </button>
            <button
              type="button"
              className="recall-item-btn recall-item-delete"
              disabled={busyId === m.id}
              title="Delete this memory"
              aria-label="Delete recalled memory"
              data-testid={`recall-delete-${m.id}`}
              onClick={() => onDelete(m)}
            >
              <X size={13} />
            </button>
          </span>
        </li>
      ))}
    </ul>
  );
}
