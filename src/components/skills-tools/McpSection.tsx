import { Plug } from "lucide-react";
import type { McpServerConfig } from "../../types";
import { McpServerRow } from "./McpServerRow";
import type { useMcpServers } from "./useMcpServers";
import type { useToolReview } from "./useToolReview";

/** The category name of the MCP servers. */
export const MCP_CAT = "MCP";

/** The MCP servers that match the search, and the way to add more. */
export function McpSection({
  rows,
  servers,
  tools,
  onBrowse,
}: {
  rows: McpServerConfig[];
  servers: ReturnType<typeof useMcpServers>;
  tools: ReturnType<typeof useToolReview>;
  onBrowse: () => void;
}) {
  const { review } = tools;
  return (
    <section className="st-section">
      <div className="st-section-head">{MCP_CAT}</div>
      {rows.length === 0 ? (
        <div className="st-empty">
          <Plug size={18} aria-hidden="true" />
          {servers.configs.length === 0
            ? "No MCP servers configured yet."
            : "No MCP servers match your search."}
        </div>
      ) : (
        rows.map((cfg) => (
          <McpServerRow
            key={cfg.name}
            cfg={cfg}
            info={servers.statusByName[cfg.name]}
            busy={servers.busy === cfg.name}
            review={review?.name === cfg.name ? review.data : null}
            onStart={() => void servers.start(cfg)}
            onStop={() => void servers.stop(cfg.name)}
            onToggle={() => servers.toggle(cfg)}
            onToggleReview={() => void tools.toggleReview(cfg.name)}
            onAcceptReview={() => void tools.acceptReview()}
            onCloseReview={tools.closeReview}
          />
        ))
      )}
      <div className="st-browse-row">
        <button
          type="button"
          className="st-browse-btn"
          onClick={onBrowse}
          data-testid="st-mcp-browse"
        >
          <Plug size={15} aria-hidden="true" /> Browse / add servers
        </button>
      </div>
    </section>
  );
}
