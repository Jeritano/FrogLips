import type { WorkflowCard } from "../../../types";

type Retry = WorkflowCard["retry"];

/** How often a failed card is tried again, and how long it waits before that.
 *  0 (the default) = no retry. */
export function RetryFields({
  retry,
  onChange,
}: {
  retry: Retry;
  onChange: (retry: Retry) => void;
}) {
  return (
    <div
      className="wf-field"
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: 8,
      }}
    >
      <label>
        <span>Retry on error (0–5)</span>
        <input
          type="number"
          step="1"
          min={0}
          max={5}
          placeholder="0 (no retry)"
          value={retry?.max ?? ""}
          onChange={(e) => {
            const v =
              e.target.value === ""
                ? 0
                : Math.max(
                    0,
                    Math.min(5, Math.floor(Number(e.target.value) || 0)),
                  );
            if (v === 0) {
              onChange(null);
            } else {
              onChange({ max: v, backoff_ms: retry?.backoff_ms ?? 1000 });
            }
          }}
        />
      </label>
      <label>
        <span>Backoff ms</span>
        <input
          type="number"
          step="100"
          min={0}
          max={60000}
          placeholder="1000"
          value={retry?.backoff_ms ?? ""}
          disabled={!retry || retry.max === 0}
          onChange={(e) => {
            const v =
              e.target.value === ""
                ? 1000
                : Math.max(
                    0,
                    Math.min(60_000, Math.floor(Number(e.target.value) || 0)),
                  );
            if (retry && retry.max > 0) {
              onChange({ ...retry, backoff_ms: v });
            }
          }}
        />
      </label>
    </div>
  );
}
