/** The category that stands for all of them. */
export const ALL = "__all__";

/** The categories with how many each holds; one of them, or all, is shown. */
export function CategoryChips({
  counts,
  active,
  onPick,
  total,
}: {
  counts: { cat: string; n: number }[];
  active: string;
  onPick: (cat: string) => void;
  total: number;
}) {
  return (
    <div className="st-chips" role="tablist" aria-label="Categories">
      <button
        type="button"
        role="tab"
        aria-selected={active === ALL}
        className={`st-chip${active === ALL ? " sel" : ""}`}
        onClick={() => onPick(ALL)}
      >
        All <span className="st-chip-count">{total}</span>
      </button>
      {counts.map(({ cat, n }) => (
        <button
          key={cat}
          type="button"
          role="tab"
          aria-selected={active === cat}
          className={`st-chip${active === cat ? " sel" : ""}`}
          onClick={() => onPick(cat)}
        >
          {cat} <span className="st-chip-count">{n}</span>
        </button>
      ))}
    </div>
  );
}
