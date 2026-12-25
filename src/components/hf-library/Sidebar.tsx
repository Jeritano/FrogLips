/** Filters of the Hugging Face search, with the choices the site offers. */
import { useMemo, useState } from "react";
import type { HfFilterOptions, HfOption } from "../../lib/tauri-api";
import { FIRST, PARAM_LAST, PARAM_STOPS, RELATIONS } from "./constants";
import type { HfFilters } from "./loader";

interface Props {
  options: HfFilterOptions;
  filters: HfFilters;
  onChange: (next: Partial<HfFilters>) => void;
}

const TOP = 7;
/** Longest list drawn at once; there are thousands of languages. */
const MOST = 80;

function Pill({
  entry,
  selected,
  onToggle,
}: {
  entry: HfOption;
  selected: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`hfl-pill ${selected ? "selected" : ""}`}
      onClick={onToggle}
      data-testid={`hfl-pill-${entry.id}`}
      aria-pressed={selected}
    >
      {entry.label}
    </button>
  );
}

function Section({
  title,
  entries,
  first,
  selected,
  onToggle,
  open = false,
}: {
  title: string;
  entries: HfOption[];
  first?: string[];
  selected: string[];
  onToggle: (id: string) => void;
  open?: boolean;
}) {
  const [shown, setShown] = useState(open || selected.length > 0);
  const [all, setAll] = useState(false);
  const [find, setFind] = useState("");
  const { top, rest } = useMemo(() => {
    const rank = (o: HfOption) => {
      const i = first?.indexOf(o.id) ?? -1;
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    const list = first
      ? [...entries].sort((a, b) => rank(a) - rank(b))
      : entries;
    // A choice stays visible while it is on, even one the list doesn't have.
    const on = selected
      .filter((id) => !list.slice(0, TOP).some((o) => o.id === id))
      .map((id) => list.find((o) => o.id === id) ?? { id, label: id });
    return { top: [...list.slice(0, TOP), ...on], rest: list.slice(TOP) };
  }, [entries, first, selected]);
  const words = find.trim().toLowerCase();
  const hits = rest.filter(
    (o) =>
      !words ||
      o.label.toLowerCase().includes(words) ||
      o.id.toLowerCase().includes(words),
  );
  const pill = (o: HfOption) => (
    <Pill
      key={o.id}
      entry={o}
      selected={selected.includes(o.id)}
      onToggle={() => onToggle(o.id)}
    />
  );
  if (entries.length === 0 && selected.length === 0) return null;
  return (
    <div className="hfl-section">
      <button
        type="button"
        className="hfl-section-header"
        onClick={() => setShown((v) => !v)}
        aria-expanded={shown}
        data-testid={`hfl-section-${title.toLowerCase().replace(/\s+/g, "-")}`}
      >
        <span className="hfl-section-title">
          {title}
          {selected.length > 0 && ` · ${selected.length}`}
        </span>
        <span className="hfl-caret">{shown ? "▾" : "▸"}</span>
      </button>
      {shown && (
        <div className="hfl-pill-list">
          {top.map(pill)}
          {rest.length > 0 && (
            <button
              type="button"
              className="hfl-pill hfl-more"
              onClick={() => setAll((v) => !v)}
              data-testid={`hfl-more-${title.toLowerCase().replace(/\s+/g, "-")}`}
            >
              {all ? "− Show fewer" : `+ ${rest.length.toLocaleString()}`}
            </button>
          )}
          {all && (
            <div className="hfl-more-popover">
              {rest.length > 20 && (
                <input
                  type="text"
                  className="hfl-name-filter hfl-find"
                  placeholder={`Find in ${title.toLowerCase()}`}
                  aria-label={`Find in ${title.toLowerCase()}`}
                  value={find}
                  onChange={(e) => setFind(e.target.value)}
                />
              )}
              {hits.slice(0, MOST).map(pill)}
              {hits.length > MOST && (
                <span className="hfl-updated">
                  {(hits.length - MOST).toLocaleString()} more — type to find
                  one
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Two-thumb HTML range slider. The thumbs are stacked on top of each other
 *  with z-index gymnastics so the user can drag either end. */
function ParamSlider({
  min,
  max,
  onChange,
}: {
  min: number;
  max: number;
  onChange: (lo: number, hi: number) => void;
}) {
  const last = PARAM_LAST;
  const range =
    min === 0 && max === last
      ? "Any size"
      : min === 0
        ? `Up to ${PARAM_STOPS[max]}`
        : max === last
          ? `${PARAM_STOPS[min]} or more`
          : `${PARAM_STOPS[min]} to ${PARAM_STOPS[max]}`;
  return (
    <div className="hfl-param-slider">
      <div className="hfl-updated" data-testid="hfl-param-range">
        {range}
      </div>
      <div className="hfl-param-track">
        <div
          className="hfl-param-range"
          style={{
            left: `${(min / last) * 100}%`,
            right: `${((last - max) / last) * 100}%`,
          }}
        />
        <input
          type="range"
          min={0}
          max={last}
          step={1}
          value={min}
          onChange={(e) => {
            const v = Number(e.target.value);
            onChange(Math.min(v, max - 1), max);
          }}
          aria-label="Minimum parameters"
          data-testid="hfl-param-min"
          className="hfl-param-input hfl-param-min"
        />
        <input
          type="range"
          min={0}
          max={last}
          step={1}
          value={max}
          onChange={(e) => {
            const v = Number(e.target.value);
            onChange(min, Math.max(v, min + 1));
          }}
          aria-label="Maximum parameters"
          data-testid="hfl-param-max"
          className="hfl-param-input hfl-param-max"
        />
      </div>
      <div className="hfl-param-marks">
        {[0, 3, 6, 9, last].map((i) => (
          <span key={i} className="hfl-param-mark">
            {PARAM_STOPS[i]}
          </span>
        ))}
      </div>
    </div>
  );
}

type ListKey =
  "libraries" | "apps" | "providers" | "languages" | "licenses" | "other";

const ACCESS: HfOption[] = [
  { id: "open", label: "Open" },
  { id: "gated", label: "Must accept terms" },
];

export function Sidebar({ options, filters: f, onChange }: Props) {
  const [tag, setTag] = useState("");
  const toggle = (key: ListKey) => (id: string) =>
    onChange({
      [key]: f[key].includes(id)
        ? f[key].filter((x) => x !== id)
        : [...f[key], id],
    });
  const list = (title: string, key: ListKey, open = false) => (
    <Section
      title={title}
      entries={options[key]}
      first={FIRST[key]}
      selected={f[key]}
      onToggle={toggle(key)}
      open={open}
    />
  );
  return (
    <aside className="hfl-sidebar" data-testid="hfl-sidebar">
      {list("Format", "libraries", true)}
      <div className="hfl-section">
        <div className="hfl-section-header" aria-disabled="true">
          <span className="hfl-section-title">Size (parameters)</span>
        </div>
        <ParamSlider
          min={f.paramMin}
          max={f.paramMax}
          onChange={(paramMin, paramMax) => onChange({ paramMin, paramMax })}
        />
      </div>
      <Section
        title="Tasks"
        entries={options.tasks}
        first={FIRST.tasks}
        selected={f.task ? [f.task] : []}
        onToggle={(id) => onChange({ task: f.task === id ? null : id })}
        open
      />
      {list("Apps", "apps", true)}
      <Section
        title="Version type"
        entries={RELATIONS}
        selected={f.relation ? [f.relation] : []}
        onToggle={(id) => onChange({ relation: f.relation === id ? null : id })}
      />
      {list("Licenses", "licenses")}
      {list("Languages", "languages")}
      <Section
        title="Access"
        entries={ACCESS}
        selected={f.gated === null ? [] : [f.gated ? "gated" : "open"]}
        onToggle={(id) => {
          const gated = id === "gated";
          onChange({ gated: f.gated === gated ? null : gated });
        }}
      />
      {list("Inference providers", "providers")}
      {list("Other", "other")}
      <form
        className="hfl-section"
        onSubmit={(e) => {
          e.preventDefault();
          const t = tag.trim();
          if (t && !f.other.includes(t)) onChange({ other: [...f.other, t] });
          setTag("");
        }}
      >
        <input
          type="text"
          className="hfl-name-filter hfl-find"
          placeholder="Add any tag, e.g. code"
          aria-label="Add any tag"
          value={tag}
          onChange={(e) => setTag(e.target.value)}
          data-testid="hfl-tag"
        />
      </form>
    </aside>
  );
}
