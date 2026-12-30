import type {
  McpServerConfig,
  McpServerInfo,
  McpToolReview,
} from "../../types";
import { McpToolReviewPanel } from "../McpToolReview";
import { Switch } from "./Switch";
import { mcpEnabled } from "./useMcpServers";

interface Props {
  cfg: McpServerConfig;
  /** How it is doing; undefined when it was never started. */
  info: McpServerInfo | undefined;
  /** It is being started or stopped, or its tool list is being accepted. */
  busy: boolean;
  /** Its tool list, while that is open. */
  review: McpToolReview | null;
  onStart: () => void;
  onStop: () => void;
  onToggle: () => void;
  onToggleReview: () => void;
  onAcceptReview: () => void;
  onCloseReview: () => void;
}

/** One MCP server with its buttons and, when opened, its tools. */
export function McpServerRow({
  cfg,
  info,
  busy,
  review,
  onStart,
  onStop,
  onToggle,
  onToggleReview,
  onAcceptReview,
  onCloseReview,
}: Props) {
  const status = info?.status ?? "stopped";
  const running = status === "running";
  const on = mcpEnabled(cfg);
  const toolsChanged = running && info?.tools_state === "changed";
  const toolsNew = running && info?.tools_state === "new";
  return (
    <>
      <div className="st-row" data-testid={`st-mcp-row-${cfg.name}`}>
        <div className="st-row-main">
          <div className="st-row-title">
            <span className="st-row-name">{cfg.name}</span>
            <span
              className={`st-badge st-badge-status${
                running ? " running" : ""
              }`}
            >
              {status}
            </span>
            {running && info && (
              <span className="st-badge st-badge-status">
                {info.tool_count} tools
              </span>
            )}
            {toolsChanged && (
              <span
                className="st-badge st-badge-status danger"
                data-testid={`st-mcp-changed-${cfg.name}`}
              >
                tool list changed
              </span>
            )}
            {toolsNew && (
              <span className="st-badge st-badge-status">
                new — review tools
              </span>
            )}
          </div>
          <div className="st-row-desc">
            {cfg.url ??
              `${cfg.command} ${(cfg.args ?? []).join(" ")}`.trim()}
            {info?.last_error ? ` — ${info.last_error}` : ""}
            {toolsChanged
              ? " — its tools are off until you review the new list"
              : ""}
          </div>
        </div>
        <div className="st-row-actions">
          {running && (
            <button
              type="button"
              className="st-browse-btn"
              onClick={onToggleReview}
              aria-expanded={review != null}
              data-testid={`st-mcp-review-btn-${cfg.name}`}
            >
              {toolsChanged || toolsNew ? "Review tools" : "Tools"}
            </button>
          )}
          {running ? (
            <button
              type="button"
              className="st-browse-btn"
              onClick={onStop}
              disabled={busy}
            >
              Stop
            </button>
          ) : (
            <button
              type="button"
              className="st-browse-btn"
              onClick={onStart}
              disabled={busy}
            >
              {busy ? "Starting…" : "Start"}
            </button>
          )}
          <Switch
            on={on}
            onToggle={onToggle}
            label={`${on ? "Disable" : "Enable"} MCP server ${cfg.name}`}
            testid={`st-mcp-toggle-${cfg.name}`}
          />
        </div>
      </div>
      {review && running && (
        <McpToolReviewPanel
          name={cfg.name}
          review={review}
          busy={busy}
          onAccept={onAcceptReview}
          onClose={onCloseReview}
        />
      )}
    </>
  );
}
