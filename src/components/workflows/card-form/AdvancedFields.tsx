import type { WorkflowNodeConfig, WorkflowNodeType } from "../../../types";

/**
 * The halt gate, the question before the next card and the budget, which the
 * runner enforces for every node type. Collapsed by default with a "• set"
 * badge so configured cards aren't silently hidden. The budget is left out for
 * the Budget node, whose own settings already have the same fields.
 */
export function AdvancedFields({
  nodeType,
  config,
  patch,
}: {
  nodeType: WorkflowNodeType | undefined;
  config: WorkflowNodeConfig | null | undefined;
  /** Changes these settings; the others stay as they are. */
  patch: (p: Partial<WorkflowNodeConfig>) => void;
}) {
  return (
    <details className="wf-field wf-collapse">
      <summary className="wf-collapse-summary">
        <span>Advanced (halt gate · budget)</span>
        {(config?.haltWhen != null ||
          config?.confirmBeforeNext != null ||
          config?.maxTokens != null ||
          config?.maxMs != null) && (
          <span
            className="wf-collapse-badge"
            title="This card has advanced settings"
          >
            • set
          </span>
        )}
      </summary>
      <div
        className="wf-collapse-body"
        style={{ display: "grid", gap: 10 }}
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: 8,
          }}
        >
          <label>
            <span>Halt when key</span>
            <input
              placeholder="scratchpad key"
              value={config?.haltWhen?.key ?? ""}
              onChange={(e) => {
                const key = e.target.value;
                patch({
                  haltWhen: key
                    ? { key, equals: config?.haltWhen?.equals ?? "" }
                    : null,
                });
              }}
            />
          </label>
          <label>
            <span>equals value</span>
            <input
              placeholder="e.g. done"
              value={config?.haltWhen?.equals ?? ""}
              disabled={!config?.haltWhen?.key}
              onChange={(e) => {
                const key = config?.haltWhen?.key;
                if (key)
                  patch({
                    haltWhen: { key, equals: e.target.value },
                  });
              }}
            />
          </label>
        </div>
        <small className="wf-field-hint">
          After this card finishes, the flow stops cleanly when the
          shared scratchpad entry at the key equals the value (cards
          write entries via the workflow_set tool). Blank key = never
          halt.
        </small>
        <label>
          <span>Ask me before the next card</span>
          <input
            placeholder="a yes/no question, e.g. Do you own this system?"
            maxLength={500}
            data-testid="wf-confirm-question"
            value={config?.confirmBeforeNext ?? ""}
            onChange={(e) =>
              patch({ confirmBeforeNext: e.target.value || null })
            }
          />
        </label>
        <small className="wf-field-hint">
          Froglips asks you this itself after the card finishes. Only Yes
          continues; No, closing the question, or 10 minutes without an
          answer stops the flow. Blank = do not ask.
        </small>
        {nodeType !== "budget" && (
          <>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 8,
              }}
            >
              <label>
                <span>Budget: max tokens</span>
                <input
                  type="number"
                  min={1}
                  step={64}
                  placeholder="no limit"
                  value={config?.maxTokens ?? ""}
                  onChange={(e) => {
                    const v =
                      e.target.value === ""
                        ? null
                        : Math.floor(Number(e.target.value));
                    patch({
                      maxTokens:
                        v != null && Number.isFinite(v) && v > 0
                          ? Math.min(1_000_000, v)
                          : null,
                    });
                  }}
                />
              </label>
              <label>
                <span>Budget: max seconds</span>
                <input
                  type="number"
                  min={1}
                  step={1}
                  placeholder="no limit"
                  value={
                    config?.maxMs != null
                      ? Math.round(config.maxMs / 1000)
                      : ""
                  }
                  onChange={(e) => {
                    const v =
                      e.target.value === ""
                        ? null
                        : Math.floor(Number(e.target.value));
                    patch({
                      maxMs:
                        v != null && Number.isFinite(v) && v > 0
                          ? Math.min(3600, v) * 1000
                          : null,
                    });
                  }}
                />
              </label>
            </div>
            <label>
              <span>When budget hit</span>
              <select
                value={config?.onExceed ?? "best"}
                onChange={(e) =>
                  patch({
                    onExceed: e.target.value as "stop" | "best",
                  })
                }
              >
                <option value="best">Return best effort so far</option>
                <option value="stop">Fail the card</option>
              </select>
            </label>
            <small className="wf-field-hint">
              Ceilings apply to every node type — the token cap per
              model call, the seconds for the whole card. Blank = no
              limit.
            </small>
          </>
        )}
      </div>
    </details>
  );
}
