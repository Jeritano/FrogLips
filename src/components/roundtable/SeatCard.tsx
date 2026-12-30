import { X } from "lucide-react";
import { Input } from "../ui";
import type { DraftSeat } from "./seats";
import type { ModelOptions } from "./useModelOptions";

interface Props {
  seat: DraftSeat;
  models: Pick<ModelOptions, "groups" | "loading">;
  onChange: (patch: Partial<DraftSeat>) => void;
  /** Absent while the table has no seat to spare. */
  onRemove?: () => void;
}

/** One participant in the editor: name, model and persona. */
export function SeatCard({ seat, models, onChange, onRemove }: Props) {
  return (
    <div className="rt-seat" style={{ ["--seat" as string]: seat.color }}>
      <div className="rt-seat-top">
        <span className="rt-dot" />
        <Input
          className="rt-seat-name"
          value={seat.name}
          onChange={(e) => onChange({ name: e.target.value })}
          aria-label="Seat name"
        />
        <select
          className="rt-seat-model"
          value={seat.optionKey}
          onChange={(e) => onChange({ optionKey: e.target.value })}
          aria-label="Model"
          disabled={models.loading}
        >
          <option value="">
            {models.loading ? "Loading models…" : "Pick a model…"}
          </option>
          {Object.entries(models.groups).map(([g, opts]) => (
            <optgroup key={g} label={g}>
              {opts.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {onRemove && (
          <button
            className="rt-seat-x"
            onClick={onRemove}
            aria-label="Remove seat"
          >
            <X size={16} />
          </button>
        )}
      </div>
      <textarea
        className="rt-seat-persona"
        rows={2}
        placeholder="Persona / stance (system prompt for this seat)…"
        value={seat.system}
        onChange={(e) => onChange({ system: e.target.value })}
      />
    </div>
  );
}
