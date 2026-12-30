import type { ToolDescriptor } from "../../lib/agent-loop/tool-registry";
import { Switch } from "./Switch";
import type { useToolSwitches } from "./useToolSwitches";

/** The built-in tools of one category, with a button for all of them. */
export function ToolSection({
  cat,
  tools,
  switches,
}: {
  cat: string;
  tools: ToolDescriptor[];
  switches: ReturnType<typeof useToolSwitches>;
}) {
  const { isOn, setToolEnabled, setCategoryEnabled } = switches;
  const names = tools.map((t) => t.name);
  const allOn = names.every(isOn);
  return (
    <section className="st-section">
      <div className="st-section-head">
        {cat}
        <button
          type="button"
          className="st-section-toggle-all"
          onClick={() => void setCategoryEnabled(names, !allOn)}
          data-testid={`st-tool-cat-toggle-${cat}`}
        >
          {allOn ? "Disable all" : "Enable all"}
        </button>
      </div>
      {tools.map((d) => {
        const on = isOn(d.name);
        return (
          <div
            className="st-row"
            key={d.name}
            data-testid={`st-tool-row-${d.name}`}
          >
            <div className="st-row-main">
              <div className="st-row-title">
                <span className="st-row-name">{d.name}</span>
                {d.dangerous && (
                  <span className="st-badge st-badge-status danger">
                    needs approval
                  </span>
                )}
              </div>
              <div className="st-row-desc">{d.schema.description}</div>
            </div>
            <div className="st-row-actions">
              <Switch
                on={on}
                onToggle={() => void setToolEnabled(d.name, !on)}
                label={`${on ? "Disable" : "Enable"} tool ${d.name}`}
                testid={`st-tool-toggle-${d.name}`}
              />
            </div>
          </div>
        );
      })}
    </section>
  );
}
