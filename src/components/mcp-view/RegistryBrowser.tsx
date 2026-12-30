import { Check } from "lucide-react";
import { api } from "../../lib/tauri-api";
import type { McpRegistryEntry, McpServerConfig } from "../../types";
import { Badge, Button, Input } from "../ui";
import { isEntryConfig, packageLaunch } from "./registry-entry";
import type { RegistrySearch } from "./useRegistrySearch";

/** The "Browse" tab: search the registry and pick a server to add. */
export function RegistryBrowser({
  search,
  configs,
  onAdd,
}: {
  search: RegistrySearch;
  /** The servers the user already has. */
  configs: McpServerConfig[];
  onAdd: (entry: McpRegistryEntry) => void;
}) {
  const { query, setQuery, entries, loading, hasMore, showMore } = search;
  return (
    <div className="mcp-browse">
      <div className="mcp-browse-bar">
        <Input
          placeholder="Search MCP servers…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {loading && entries.length === 0 ? (
        <div
          className="skeleton-list"
          aria-busy="true"
          aria-label="Loading registry"
        >
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      ) : (
        <div className="mcp-cards">
          {entries.map((e) => (
            <EntryCard
              key={e.id}
              entry={e}
              installed={configs.some((c) => isEntryConfig(c, e))}
              onAdd={() => onAdd(e)}
            />
          ))}
          {!loading && entries.length === 0 && (
            <div className="mcp-empty">No servers found.</div>
          )}
          {hasMore && entries.length > 0 && (
            <div className="mcp-more">
              <Button
                size="sm"
                variant="secondary"
                disabled={loading}
                onClick={showMore}
              >
                {loading ? "Loading…" : "Show more"}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function EntryCard({
  entry: e,
  installed,
  onAdd,
}: {
  entry: McpRegistryEntry;
  installed: boolean;
  onAdd: () => void;
}) {
  const canAdd =
    e.transport === "remote" ||
    (e.transport === "package" && packageLaunch(e) !== null);
  return (
    <div className="mcp-card">
      <div className="mcp-card-head">
        <span className="mcp-card-name" title={e.id}>
          {e.title}
        </span>
        <Badge
          tone={
            e.transport === "remote"
              ? "accent"
              : e.transport === "package"
                ? "neutral"
                : "warn"
          }
        >
          {e.transport}
        </Badge>
      </div>
      <div className="mcp-card-desc">{e.description}</div>
      <div className="mcp-card-foot">
        <span className="mcp-card-meta">
          {e.package_registry && (
            <span className="mcp-card-pkg">{e.package_registry}</span>
          )}
        </span>
        {installed ? (
          <Button size="sm" variant="ghost" disabled>
            Added <Check size={14} />
          </Button>
        ) : canAdd ? (
          <Button size="sm" variant="primary" onClick={onAdd}>
            Add
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => e.homepage && void api.openExternal(e.homepage)}
            disabled={!e.homepage}
          >
            Open ↗
          </Button>
        )}
      </div>
    </div>
  );
}
