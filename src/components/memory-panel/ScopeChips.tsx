import { SCOPE_LABELS, type ScopeFilter } from "./scopes";

/** Show the memories of every scope, or of one. */
export function ScopeChips({
  filter,
  onPick,
}: {
  filter: ScopeFilter;
  onPick: (s: ScopeFilter) => void;
}) {
  return (
    <div
      className="memory-scope-chips"
      data-testid="memory-scope-chips"
      role="tablist"
    >
      {(["all", "global", "project", "conversation"] as const).map((s) => (
        <button
          key={s}
          role="tab"
          aria-selected={filter === s}
          data-testid={`scope-chip-${s}`}
          className={`pill memory-scope-chip ${filter === s ? "active is-on" : ""}`}
          onClick={() => onPick(s)}
        >
          {s === "all" ? "All" : SCOPE_LABELS[s]}
        </button>
      ))}
    </div>
  );
}
