import type { WorkflowCard } from "../../../types";

type Params = WorkflowCard["params"];

/** Temperature, top-p and max tokens for this card; blank = the backend's
 *  default. */
export function ModelParamsFields({
  params,
  onChange,
}: {
  params: Params;
  onChange: (params: Params) => void;
}) {
  return (
    <div
      className="wf-field"
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 1fr 1fr",
        gap: 8,
      }}
    >
      <label>
        <span>Temperature (0–2)</span>
        <input
          type="number"
          step="0.1"
          min={0}
          max={2}
          placeholder="default"
          value={params?.temperature ?? ""}
          onChange={(e) => {
            const v =
              e.target.value === "" ? null : Number(e.target.value);
            // Clamp on write — the HTML min/max are advisory for typed
            // input, so an out-of-range value would otherwise persist
            // and run live this session (it only self-heals on reload).
            onChange({
              ...(params ?? {}),
              temperature: Number.isFinite(v)
                ? Math.min(2, Math.max(0, v as number))
                : null,
            });
          }}
        />
      </label>
      <label>
        <span>Top-p (0–1)</span>
        <input
          type="number"
          step="0.05"
          min={0}
          max={1}
          placeholder="default"
          value={params?.top_p ?? ""}
          onChange={(e) => {
            const v =
              e.target.value === "" ? null : Number(e.target.value);
            onChange({
              ...(params ?? {}),
              top_p: Number.isFinite(v)
                ? Math.min(1, Math.max(0, v as number))
                : null,
            });
          }}
        />
      </label>
      <label>
        <span>Max tokens</span>
        <input
          type="number"
          step="64"
          min={1}
          placeholder="default"
          value={params?.max_tokens ?? ""}
          onChange={(e) => {
            const v =
              e.target.value === "" ? null : Number(e.target.value);
            onChange({
              ...(params ?? {}),
              max_tokens:
                Number.isFinite(v) && v! > 0
                  ? Math.min(131072, Math.floor(v!))
                  : null,
            });
          }}
        />
      </label>
    </div>
  );
}
