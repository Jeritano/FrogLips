import { memo, useMemo, useState } from "react";
import { OUTLIVES_RUN_TOOLS } from "../../../lib/agent-loop/dispatch";
import {
  applyMasterToggle,
  defaultCollapsed,
  loadCollapseState,
  masterStateOf,
  resolveToolGroups,
  saveCollapseState,
  type CollapseMap,
} from "../tool-categories";
import { ALL_TOOLS } from "./all-tools";

/** How a Flow handles a tool whose effect outlasts the run. */
const NEEDS_PERSON_HINT =
  "Keeps something after the run (a memory, the clipboard, an opened result, a saved skill or a saved Flow), " +
  "so you approve every call yourself: a run you start asks you, with or " +
  "without auto-approve, and a scheduled run does not offer it.";

/**
 * The tools a card may use. Renders ALL_TOOLS bucketed by `TOOL_CATEGORIES`. Each group has:
 *   - a header row with a tri-state master checkbox (none/some/all)
 *   - a disclosure ▸/▾ toggle that remembers collapse state in localStorage
 *   - "N of M selected" indicator
 * Tools not in any category surface in an auto-generated "Other" group
 * so a contributor adding a new tool without categorizing it produces a
 * visible signal instead of silent omission.
 */
export const ToolPicker = memo(function ToolPicker({
  selected,
  onChange,
  onToggleOne,
}: {
  selected: string[];
  onChange: (next: string[]) => void;
  onToggleOne: (tool: string) => void;
}) {
  // Tools a template or an import gave the card that the list does not offer.
  const [unlisted] = useState(() =>
    selected.filter((t) => !ALL_TOOLS.includes(t)),
  );
  // Recomputing per-render is fine but the memo also keeps the dev-console
  // warning from firing on every render of a card.
  const groups = useMemo(
    () => [
      ...resolveToolGroups(ALL_TOOLS),
      ...(unlisted.length > 0
        ? [
            {
              id: "card-only",
              label: "Set by this card",
              description: "Tools this card came with",
              tools: unlisted,
            },
          ]
        : []),
    ],
    [unlisted],
  );

  const [collapse, setCollapse] = useState<CollapseMap>(() =>
    loadCollapseState(),
  );

  const toggleCollapse = (id: string, defaultClosed: boolean) => {
    setCollapse((prev) => {
      // If the user has never touched this group, prev[id] is undefined
      // and the rule-based default applies. Toggle inverts whatever the
      // user is currently looking at — defaultClosed when undefined.
      const current = prev[id] ?? defaultClosed;
      const next = { ...prev, [id]: !current };
      saveCollapseState(next);
      return next;
    });
  };

  return (
    <div className="wf-field">
      <span>Tools</span>
      <div className="wf-tool-categories">
        {groups.map((cat) => {
          const master = masterStateOf(selected, cat.tools);
          const hits = cat.tools.reduce(
            (n, t) => n + (selected.includes(t) ? 1 : 0),
            0,
          );
          const ruleDefault = defaultCollapsed(hits, cat.tools.length);
          const isCollapsed = collapse[cat.id] ?? ruleDefault;
          // Every control inside the picker is a <button>, not a
          // <label>+<input type=checkbox>: buttons can't be overlaid by their
          // text, can't have their click hijacked by a parent label, and
          // render the same way across every theme.
          return (
            <div key={cat.id} className="wf-tool-cat">
              <div className="wf-tool-cat-head">
                <button
                  type="button"
                  className="wf-tool-cat-disclose"
                  aria-expanded={!isCollapsed}
                  aria-controls={`wf-tool-cat-body-${cat.id}`}
                  onClick={() => toggleCollapse(cat.id, ruleDefault)}
                  title={cat.description}
                >
                  <span aria-hidden="true">{isCollapsed ? "▸" : "▾"}</span>{" "}
                  {cat.label}
                </button>
                <button
                  type="button"
                  className="wf-tool-cat-master"
                  aria-pressed={master === "all"}
                  data-state={master}
                  onClick={() =>
                    onChange(applyMasterToggle(selected, cat.tools))
                  }
                  title={
                    master === "all"
                      ? `Deselect all ${cat.label} tools`
                      : `Select all ${cat.label} tools`
                  }
                >
                  <span className="wf-tool-cat-count">
                    {hits} / {cat.tools.length}
                  </span>
                  <span className="wf-tool-cat-master-glyph" aria-hidden="true">
                    {master === "all" ? "☑" : master === "some" ? "◐" : "☐"}
                  </span>
                </button>
              </div>
              {!isCollapsed && (
                <div
                  id={`wf-tool-cat-body-${cat.id}`}
                  className="wf-tool-cat-body"
                >
                  {cat.tools.map((tool) => {
                    const isOn = selected.includes(tool);
                    const asks = OUTLIVES_RUN_TOOLS.has(tool);
                    return (
                      <button
                        key={tool}
                        type="button"
                        className={asks ? "wf-tool-item wf-tool-item-asks" : "wf-tool-item"}
                        data-on={isOn}
                        aria-pressed={isOn}
                        onClick={() => onToggleOne(tool)}
                        title={asks ? NEEDS_PERSON_HINT : undefined}
                      >
                        <span className="wf-tool-item-name">{tool}</span>
                        {asks && (
                          <span className="wf-tool-item-note" data-testid={`wf-tool-needs-person-${tool}`}>
                            asks you
                          </span>
                        )}
                        <span className="wf-tool-item-check" aria-hidden="true">
                          {isOn ? "☑" : "☐"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <p className="wf-field-hint">
        No tools selected = the role&apos;s own tools. A role without a tool
        list, such as General, gets every tool, including shell, the web and
        connected MCP servers. Click a category checkbox to toggle every tool in
        that group at once.
      </p>
    </div>
  );
});
