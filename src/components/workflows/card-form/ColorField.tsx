import { WORKFLOW_CARD_COLORS, type WorkflowCard } from "../../../types";

/** The card's color, to tell agents apart on a busy canvas. */
export function ColorField({
  color,
  onChange,
}: {
  color: WorkflowCard["color"];
  onChange: (color: string | null) => void;
}) {
  return (
    <div className="wf-field">
      <span>Card color</span>
      <div
        className="wf-color-row"
        role="radiogroup"
        aria-label="Card accent color"
      >
        {WORKFLOW_CARD_COLORS.map((c) => {
          const selected = (color ?? null) === c.value;
          return (
            <button
              key={c.name}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`wf-color-swatch${selected ? " selected" : ""}${c.value === null ? " wf-color-default" : ""}`}
              style={c.value ? { background: c.value } : undefined}
              title={c.name}
              aria-label={c.name}
              onClick={() => onChange(c.value)}
            />
          );
        })}
      </div>
    </div>
  );
}
