import {
  environmentNote,
  isRemoteConfig,
  variablesInEnvironment,
} from "../../lib/mcp-servers";
import type { McpServerConfig, McpServerInfo } from "../../types";
import { ErrorBar } from "../ErrorBar";
import { VisibleText } from "../VisibleText";

interface Props {
  cfg: McpServerConfig;
  /** What the backend says about it; undefined when it was never started. */
  live: McpServerInfo | undefined;
  toolNames: string[];
  /** What the server wrote to stderr, or null while that is closed. */
  stderr: string | null;
  removeLabel: string;
  removeDisabled: boolean;
  onStart: () => void;
  onStop: () => void;
  onRestart: () => void;
  onToggleStderr: () => void;
  onRemove: () => void;
}

/** One configured server: its state, command, tools and buttons. */
export function ServerCard({
  cfg,
  live,
  toolNames,
  stderr,
  removeLabel,
  removeDisabled,
  onStart,
  onStop,
  onRestart,
  onToggleStderr,
  onRemove,
}: Props) {
  const status = live?.status ?? "stopped";
  const exposed = variablesInEnvironment(cfg);
  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: 6,
        padding: 8,
        marginBottom: 8,
        background: "var(--surface)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <strong style={{ fontSize: 13 }}>{cfg.name}</strong>
        <span
          className={`agent-status-pill status-${status === "running" ? "tool" : "idle"}`}
          style={{ fontSize: 11 }}
        >
          {status}
        </span>
        <span className="agent-settings-hint" style={{ fontSize: 11 }}>
          {live ? `${live.tool_count} tools` : "not running"}
        </span>
        <div style={{ marginLeft: "auto", display: "flex", gap: 4 }}>
          {status === "running" ? (
            <button className="agent-settings-btn" onClick={onStop}>
              Stop
            </button>
          ) : (
            <button className="agent-settings-btn" onClick={onStart}>
              Start
            </button>
          )}
          <button className="agent-settings-btn" onClick={onRestart}>
            Restart
          </button>
          <button className="agent-settings-btn" onClick={onToggleStderr}>
            Stderr
          </button>
          <button
            className="agent-settings-btn"
            disabled={removeDisabled}
            onClick={onRemove}
          >
            {removeLabel}
          </button>
        </div>
      </div>
      <div
        style={{ fontSize: 11, color: "var(--text-muted)", padding: "4px 0" }}
      >
        <code>
          {isRemoteConfig(cfg)
            ? (cfg.url ?? "remote")
            : `${cfg.command}${cfg.args && cfg.args.length ? " " + cfg.args.join(" ") : ""}`}
        </code>
      </div>
      {exposed.length > 0 && (
        <div
          className="agent-settings-hint"
          style={{ fontSize: 11 }}
          role="note"
        >
          ⚠ {environmentNote(exposed)}
        </div>
      )}
      {live?.last_error && (
        <ErrorBar
          message={`Server error: ${live.last_error}`}
          dismissable={false}
          onRetry={onRestart}
          retryLabel="Restart"
        />
      )}
      {toolNames.length > 0 && (
        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
          tools: {toolNames.map((n) => `mcp__${cfg.name}__${n}`).join(", ")}
        </div>
      )}
      {stderr !== null && (
        <pre
          style={{
            marginTop: 6,
            padding: 6,
            fontSize: 11,
            maxHeight: 180,
            overflow: "auto",
            whiteSpace: "pre-wrap",
            background: "var(--bg)",
            border: "1px solid var(--border)",
            borderRadius: 4,
            color: "var(--text-muted)",
          }}
        >
          <VisibleText text={stderr} />
        </pre>
      )}
    </div>
  );
}
