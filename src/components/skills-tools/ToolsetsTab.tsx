import { useMemo, useState } from "react";
import {
  TOOL_REGISTRY,
  type ToolCategory,
} from "../../lib/agent-loop/tool-registry";
import { ALL, CategoryChips } from "./CategoryChips";
import { matches } from "./matches";
import { McpBrowseOverlay } from "./McpBrowseOverlay";
import { MCP_CAT, McpSection } from "./McpSection";
import { ToolSection } from "./ToolSection";
import { useMcpServers } from "./useMcpServers";
import { useToolReview } from "./useToolReview";
import { useToolSwitches } from "./useToolSwitches";

/** The built-in tools by category, and the MCP servers. */
export function ToolsetsTab({
  search,
  activeCat,
  setActiveCat,
  onError,
}: {
  search: string;
  activeCat: string;
  setActiveCat: (c: string) => void;
  onError: (e: string | null) => void;
}) {
  const [browseOpen, setBrowseOpen] = useState(false);
  const switches = useToolSwitches(onError);
  const servers = useMcpServers(browseOpen, onError);
  const tools = useToolReview({
    refreshServers: servers.refreshServers,
    onBusy: servers.setBusy,
    onError,
  });
  const { configs } = servers;

  // Built-in tools (chat scope only — workflow/subagent-special tools are not
  // user-facing capabilities of the chat agent).
  const builtins = useMemo(
    () => TOOL_REGISTRY.filter((d) => d.scope === "chat"),
    [],
  );

  // Category chips: built-in tool categories present + "MCP".
  const builtinCats = useMemo(() => {
    const m = new Map<ToolCategory, number>();
    for (const d of builtins) m.set(d.category, (m.get(d.category) ?? 0) + 1);
    return m;
  }, [builtins]);

  const counts = useMemo(() => {
    const arr = [...builtinCats.entries()]
      .map(([cat, n]) => ({ cat: cat as string, n }))
      .sort((a, b) => a.cat.localeCompare(b.cat));
    arr.push({ cat: MCP_CAT, n: configs.length });
    return arr;
  }, [builtinCats, configs.length]);

  const total = builtins.length + configs.length;

  const toolSections = useMemo(() => {
    if (activeCat === MCP_CAT) return [];
    const filtered = builtins.filter(
      (d) =>
        (activeCat === ALL || d.category === activeCat) &&
        matches(search, d.name, d.schema.description, d.category),
    );
    const byCat = new Map<ToolCategory, typeof builtins>();
    for (const d of filtered) {
      const arr = byCat.get(d.category) ?? [];
      arr.push(d);
      byCat.set(d.category, arr);
    }
    return [...byCat.entries()]
      .map(([cat, tools]) => ({
        cat: cat as string,
        tools: tools.sort((a, b) => a.name.localeCompare(b.name)),
      }))
      .sort((a, b) => a.cat.localeCompare(b.cat));
  }, [builtins, activeCat, search]);

  const showMcp = activeCat === ALL || activeCat === MCP_CAT;
  const mcpRows = useMemo(
    () =>
      configs.filter((c) =>
        matches(search, c.name, c.url ?? "", c.command ?? ""),
      ),
    [configs, search],
  );

  const nothing =
    toolSections.length === 0 && (!showMcp || mcpRows.length === 0);

  return (
    <>
      <CategoryChips
        counts={counts}
        active={activeCat}
        onPick={setActiveCat}
        total={total}
      />

      <div className="st-body" data-testid="st-toolsets-body">
        <div className="st-note">
          A tool turned off here is not offered to the agent and is refused if
          the agent calls it anyway. Tools left on still ask for your approval
          where they normally would.
        </div>

        {toolSections.map(({ cat, tools }) => (
          <ToolSection key={cat} cat={cat} tools={tools} switches={switches} />
        ))}

        {showMcp && (
          <McpSection
            rows={mcpRows}
            servers={servers}
            tools={tools}
            onBrowse={() => setBrowseOpen(true)}
          />
        )}

        {nothing && !showMcp && (
          <div className="st-empty">No tools match your search.</div>
        )}
      </div>

      {browseOpen && (
        <McpBrowseOverlay onClose={() => setBrowseOpen(false)} />
      )}
    </>
  );
}
