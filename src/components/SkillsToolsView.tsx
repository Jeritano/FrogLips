import { useCallback, useState } from "react";
import { X } from "lucide-react";
import { ALL } from "./skills-tools/CategoryChips";
import { SkillsTab } from "./skills-tools/SkillsTab";
import { ToolsetsTab } from "./skills-tools/ToolsetsTab";

/* ── Skills & Tools hub ───────────────────────────────────────────────────
 *
 * One unified main-pane surface (Hermes "Skills & Tools" model) over the three
 * capability sources:
 *   • Claude skills   — api.claudeSkill* + ClaudeSkillSummary.{enabled,pinned}
 *   • Built-in tools  — TOOL_REGISTRY, gated by settings.disabled_tools
 *   • MCP servers     — settings.mcp_servers[].enabled + live status
 *
 * This component is UI only. The agent loop enforces these settings: a tool
 * or MCP server switched off here is neither offered to the model nor run if
 * the model calls it anyway. Per-tool confirmation still applies to the rest.
 *
 * The MCP registry browse + add/install flow is NOT re-implemented: the
 * "Browse / add servers" affordance opens the existing <McpView/> in an overlay
 * so its registry-search + connect path is reused verbatim.
 */

type TopTab = "skills" | "toolsets";

export function SkillsToolsView() {
  const [tab, setTab] = useState<TopTab>("skills");
  const [search, setSearch] = useState("");
  const [activeCat, setActiveCat] = useState<string>(ALL);
  const [err, setErr] = useState<string | null>(null);

  // Reset the category filter when switching tabs — the chip sets differ.
  const onSetTab = useCallback((t: TopTab) => {
    setTab(t);
    setActiveCat(ALL);
    setSearch("");
    setErr(null);
  }, []);

  const tabBar = (
    <div className="st-tabs" role="tablist" aria-label="Skills & Tools">
      <button
        type="button"
        role="tab"
        aria-selected={tab === "skills"}
        className={`st-tab${tab === "skills" ? " sel" : ""}`}
        onClick={() => onSetTab("skills")}
        data-testid="st-tab-skills"
      >
        Skills
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === "toolsets"}
        className={`st-tab${tab === "toolsets" ? " sel" : ""}`}
        onClick={() => onSetTab("toolsets")}
        data-testid="st-tab-toolsets"
      >
        Toolsets
      </button>
      <div className="st-tabspacer" />
      <input
        type="search"
        className="st-search"
        placeholder={tab === "skills" ? "Search skills…" : "Search tools…"}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        aria-label={tab === "skills" ? "Search skills" : "Search tools"}
        data-testid="st-search"
      />
    </div>
  );

  return (
    <div className="st-root" data-testid="skills-tools-view">
      {tabBar}

      {err && (
        <div className="st-err" role="alert">
          {err}
          <button
            type="button"
            className="st-err-x"
            onClick={() => setErr(null)}
            aria-label="Dismiss error"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {tab === "skills" ? (
        <SkillsTab
          search={search}
          activeCat={activeCat}
          setActiveCat={setActiveCat}
          onError={setErr}
        />
      ) : (
        <ToolsetsTab
          search={search}
          activeCat={activeCat}
          setActiveCat={setActiveCat}
          onError={setErr}
        />
      )}
    </div>
  );
}
