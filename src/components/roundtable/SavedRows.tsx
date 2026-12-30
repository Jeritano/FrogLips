import { X } from "lucide-react";
import type { TwoClickConfirm } from "../../lib/use-two-click-confirm";

export interface SavedRow {
  /** Unique on the page: tells which row waits for its second click. */
  key: string;
  name: string;
  /** What the delete button calls it, when not just the name. */
  spokenName?: string;
  meta: string;
  onOpen: () => void;
  onDelete: () => void;
}

/** Saved tables or outcomes: click to open, two clicks to delete. */
export function SavedRows({
  rows,
  confirmer,
}: {
  rows: SavedRow[];
  confirmer: TwoClickConfirm;
}) {
  return (
    <ul className="wf-list">
      {rows.map(({ key, name, spokenName = name, meta, onOpen, onDelete }) => {
        const armed = confirmer.armed === key;
        return (
          <li key={key} className="wf-list-item">
            <button type="button" className="wf-list-open" onClick={onOpen}>
              <span className="wf-list-name">{name}</span>
              <span className="wf-list-meta">{meta}</span>
            </button>
            <button
              type="button"
              className="wf-list-del"
              data-armed={armed || undefined}
              onClick={() => confirmer.request(key, onDelete)}
              aria-label={
                armed ? `Delete ${spokenName} for good` : `Delete ${spokenName}`
              }
            >
              {armed ? "Delete?" : <X size={16} />}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
