import type { NodeFieldsProps } from "./fields";

/** What the card does with the notes the cards of a run share. */
export function BlackboardFields({ config, patch }: NodeFieldsProps) {
  return (
    <label>
      <span>Operation</span>
      <select
        value={config.blackboardOp ?? "snapshot"}
        onChange={(e) =>
          patch({
            blackboardOp: e.target.value as
              | "summarize"
              | "snapshot"
              | "clear",
          })
        }
      >
        <option value="snapshot">Snapshot (dump shared state)</option>
        <option value="summarize">Summarize (brief the next agent)</option>
        <option value="clear">Clear (reset shared state)</option>
      </select>
    </label>
  );
}
