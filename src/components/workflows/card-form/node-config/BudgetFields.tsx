import { clampInt, type NodeFieldsProps } from "./fields";

/** The most tokens and seconds the card may use. */
export function BudgetFields({ config, patch }: NodeFieldsProps) {
  return (
    <>
      <div
        style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}
      >
        <label>
          <span>Max tokens</span>
          <input
            type="number"
            min={1}
            step={64}
            placeholder="unlimited"
            value={config.maxTokens ?? ""}
            onChange={(e) =>
              patch({ maxTokens: clampInt(e.target.value, 1, 1_000_000) })
            }
          />
        </label>
        <label>
          <span>Max seconds</span>
          <input
            type="number"
            min={1}
            step={1}
            placeholder="unlimited"
            value={
              config.maxMs != null ? Math.round(config.maxMs / 1000) : ""
            }
            onChange={(e) => {
              const s = clampInt(e.target.value, 1, 3600);
              patch({ maxMs: s == null ? null : s * 1000 });
            }}
          />
        </label>
      </div>
      <label>
        <span>When ceiling hit</span>
        <select
          value={config.onExceed ?? "best"}
          onChange={(e) =>
            patch({ onExceed: e.target.value as "stop" | "best" })
          }
        >
          <option value="best">Return best effort so far</option>
          <option value="stop">Fail the card</option>
        </select>
      </label>
    </>
  );
}
