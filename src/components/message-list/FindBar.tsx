import type { RefObject } from "react";

export interface FindBarProps {
  query: string;
  onQueryChange: (q: string) => void;
  current: number;
  total: number;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
}

/** Find in the open chat (Cmd+F). */
export function FindBar({
  query,
  onQueryChange,
  current,
  total,
  onNext,
  onPrev,
  onClose,
  inputRef,
}: FindBarProps) {
  return (
    <div className="find-bar" data-testid="find-bar" role="search">
      <input
        ref={inputRef}
        className="find-input"
        data-testid="find-input"
        type="text"
        placeholder="Find in conversation"
        aria-label="Find in conversation"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) onPrev();
            else onNext();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
      />
      <span className="find-count" data-testid="find-count" aria-live="polite">
        {total > 0 ? `${current + 1}/${total}` : query ? "0/0" : ""}
      </span>
      <button
        type="button"
        className="find-nav"
        data-testid="find-prev"
        onClick={onPrev}
        disabled={total === 0}
        title="Previous match (Shift+Enter)"
        aria-label="Previous match"
      >
        ↑
      </button>
      <button
        type="button"
        className="find-nav"
        data-testid="find-next"
        onClick={onNext}
        disabled={total === 0}
        title="Next match (Enter)"
        aria-label="Next match"
      >
        ↓
      </button>
      <button
        type="button"
        className="find-close"
        data-testid="find-close"
        onClick={onClose}
        title="Close (Esc)"
        aria-label="Close find"
      >
        ✕
      </button>
    </div>
  );
}
