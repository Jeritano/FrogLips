import { Plug } from "lucide-react";
import {
  environmentNote,
  isRemoteConfig,
  variablesInEnvironment,
} from "../../lib/mcp-servers";
import type { TwoClickConfirm } from "../../lib/use-two-click-confirm";
import type { McpServerConfig, McpServerInfo } from "../../types";
import { EmptyState } from "../EmptyState";
import { Badge, Button, Spinner } from "../ui";
import type { McpServers } from "./useMcpServers";

/** The "Installed" tab: every configured server with its state and tools. */
export function InstalledServers({
  servers,
  removeConfirm,
  adding,
  onBrowse,
}: {
  servers: McpServers;
  removeConfirm: TwoClickConfirm;
  /** The form is open above the list. */
  adding: boolean;
  onBrowse: () => void;
}) {
  const { configs, statusByName, tools, busy, start, stop, remove } = servers;
  return (
    <div className="mcp-list">
      {configs.length === 0 && !adding && (
        <EmptyState
          icon={<Plug size={24} />}
          heading="No MCP servers yet"
          cta={
            <button className="mcp-link" onClick={onBrowse}>
              Browse the registry →
            </button>
          }
        />
      )}
      {configs.map((cfg) => (
        <ServerRow
          key={cfg.name}
          cfg={cfg}
          info={statusByName[cfg.name]}
          toolNames={tools[cfg.name] ?? []}
          busy={busy.has(cfg.name)}
          removeConfirm={removeConfirm}
          onStart={() => void start(cfg)}
          onStop={() => void stop(cfg.name)}
          onRemove={() => void remove(cfg)}
        />
      ))}
    </div>
  );
}

function ServerRow({
  cfg,
  info,
  toolNames,
  busy,
  removeConfirm,
  onStart,
  onStop,
  onRemove,
}: {
  cfg: McpServerConfig;
  /** What the backend says about it; undefined when it was never started. */
  info: McpServerInfo | undefined;
  toolNames: string[];
  /** A start, stop or add of this server is in progress. */
  busy: boolean;
  removeConfirm: TwoClickConfirm;
  onStart: () => void;
  onStop: () => void;
  onRemove: () => void;
}) {
  const status = info?.status ?? "stopped";
  const running = status === "running";
  const address = cfg.url ?? `${cfg.command} ${(cfg.args ?? []).join(" ")}`;
  const exposed = variablesInEnvironment(cfg);
  return (
    <div className="mcp-item">
      <div className="mcp-item-head">
        <span className={`mcp-dot ${status}`} />
        <span className="mcp-item-name">{cfg.name}</span>
        <Badge tone={isRemoteConfig(cfg) ? "accent" : "neutral"}>
          {isRemoteConfig(cfg) ? "remote" : "stdio"}
        </Badge>
        {running && (
          <span className="mcp-toolcount">{toolNames.length} tools</span>
        )}
        <div className="mcp-tabspacer" />
        {running ? (
          <Button size="sm" variant="ghost" onClick={onStop} disabled={busy}>
            Stop
          </Button>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            onClick={onStart}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? <Spinner label="Starting" /> : "Start"}
          </Button>
        )}
        <Button
          size="sm"
          variant={removeConfirm.armed === cfg.name ? "danger" : "ghost"}
          disabled={busy}
          onClick={() => removeConfirm.request(cfg.name, onRemove)}
        >
          {removeConfirm.labelFor(cfg.name, "Remove")}
        </Button>
      </div>
      <div className="mcp-item-sub" title={address}>
        {address}
      </div>
      {exposed.length > 0 && (
        <div className="mcp-note" role="note">
          ⚠ {environmentNote(exposed)}
        </div>
      )}
      {info?.last_error && (
        <div className="mcp-item-err">{info.last_error}</div>
      )}
      {running && toolNames.length > 0 && (
        <div className="mcp-toolchips">
          {toolNames.slice(0, 12).map((t) => (
            <span className="mcp-toolchip" key={t}>
              {t}
            </span>
          ))}
          {toolNames.length > 12 && (
            <span className="mcp-toolchip">+{toolNames.length - 12}</span>
          )}
        </div>
      )}
    </div>
  );
}
