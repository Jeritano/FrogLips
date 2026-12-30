import { useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { api } from "../lib/tauri-api";
import { useTwoClickConfirm } from "../lib/use-two-click-confirm";
import type { McpRegistryEntry } from "../types";
import { ClaudeSkillsPanel } from "./ClaudeSkillsPanel";
import { InstalledServers } from "./mcp-view/InstalledServers";
import {
  deriveName,
  freeName,
  packageLaunch,
  stillNeeded,
} from "./mcp-view/registry-entry";
import { RegistryBrowser } from "./mcp-view/RegistryBrowser";
import {
  configFromForm,
  EMPTY_FORM,
  formForEntry,
  type ServerForm,
} from "./mcp-view/server-form";
import { ServerFormPanel } from "./mcp-view/ServerFormPanel";
import { useMcpServers } from "./mcp-view/useMcpServers";
import { useRegistrySearch } from "./mcp-view/useRegistrySearch";
import { Button } from "./ui";
import "../styles/mcp.css";

/* ── MCP Tools hub ──────────────────────────────────────────────────────
 * One surface to browse MCP server registries, install/connect servers
 * (local stdio packages OR remote streamable-HTTP endpoints), and manage the
 * running set (status, tools, start/stop/remove). settings.json is the source
 * of truth for the configured set (see lib/mcp-servers); `localStorage` is a
 * pre-paint index only, shared with the legacy Agent-Settings panel so both
 * surfaces paint the same list immediately. Remote tokens live in the
 * Keychain (Rust side), each bound to the server address it was saved for.
 */
export function McpView() {
  const [tab, setTab] = useState<"installed" | "browse">("installed");
  const [err, setErr] = useState<string | null>(null);
  // Soft info banner, distinct from the red error.
  const [note, setNote] = useState<string | null>(null);
  // The Claude Skills library opens from here too: MCP servers are the other
  // "things the agent can do".
  const [skillsOpen, setSkillsOpen] = useState(false);
  const removeConfirm = useTwoClickConfirm();
  const servers = useMcpServers(setErr);
  const search = useRegistrySearch(tab === "browse", setErr);
  // The server being added, typed by hand or filled in from the registry.
  const [form, setForm] = useState<ServerForm | null>(null);

  /** The server the form describes, or null after saying what is wrong. */
  function newServer(f: ServerForm) {
    const name = deriveName(f.name.trim() || "server");
    if (servers.configs.some((c) => c.name === name)) {
      setErr(`A server named '${name}' already exists.`);
      return null;
    }
    const cfg = configFromForm(f, name);
    if ("error" in cfg) {
      setErr(cfg.error);
      return null;
    }
    return cfg;
  }

  function connect(f: ServerForm) {
    const cfg = newServer(f);
    if (!cfg) return;
    void servers.add(
      cfg,
      async () => {
        if (cfg.url)
          await api.mcpStartRemoteServer(
            cfg.name,
            cfg.url,
            f.token || undefined,
          );
        else
          await api.mcpStartServer(
            cfg.name,
            cfg.command,
            cfg.args,
            cfg.env,
            cfg.env_files ?? [],
          );
      },
      () => setForm(null),
    );
  }

  // One-click OAuth: authorize a remote server in the browser — no API key.
  function connectInBrowser(f: ServerForm) {
    const cfg = newServer(f);
    if (!cfg?.url) return;
    const { name, url } = cfg;
    void servers.add(
      cfg,
      () => api.mcpOauthConnect(name, url),
      () => setForm(null),
    );
  }

  // Add on a registry card: opens the form filled in, to check and connect.
  function addFromEntry(e: McpRegistryEntry) {
    setForm(formForEntry(e, freeName(e, servers.configs)));
    setTab("installed");
    if (e.transport === "remote" && e.remote_url) return;
    if (packageLaunch(e)) setNote(stillNeeded(e));
    else
      setErr(
        "This server has no npm or PyPI package. Fill in the command yourself.",
      );
  }

  function showTab(next: "installed" | "browse") {
    if (next === "browse") setForm(null);
    setErr(null);
    setNote(null);
    setTab(next);
  }

  return (
    <div className="mcp-root" data-testid="mcp-view">
      <div className="mcp-tabs" role="tablist">
        <Tab
          selected={tab === "installed"}
          onClick={() => showTab("installed")}
        >
          Installed
          {servers.configs.length ? ` (${servers.configs.length})` : ""}
        </Tab>
        <Tab selected={tab === "browse"} onClick={() => showTab("browse")}>
          Browse
        </Tab>
        <button
          className="mcp-tab"
          data-testid="mcp-skills-button"
          onClick={() => setSkillsOpen(true)}
        >
          Skills
        </button>
        <div className="mcp-tabspacer" />
        {tab === "installed" && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setForm(EMPTY_FORM)}
          >
            + Add manually
          </Button>
        )}
      </div>

      <ClaudeSkillsPanel
        open={skillsOpen}
        onClose={() => setSkillsOpen(false)}
      />

      {err && (
        <div className="mcp-err" role="alert">
          {err}
          <DismissButton onClick={() => setErr(null)} />
        </div>
      )}
      {note && !err && (
        <div className="mcp-note" role="status">
          {note}
          <DismissButton onClick={() => setNote(null)} />
        </div>
      )}

      {tab === "installed" && form && (
        <ServerFormPanel
          form={form}
          onChange={setForm}
          busy={servers.busy.size > 0}
          onConnect={() => connect(form)}
          onConnectInBrowser={() => connectInBrowser(form)}
          onCancel={() => setForm(null)}
        />
      )}

      {tab === "installed" ? (
        <InstalledServers
          servers={servers}
          removeConfirm={removeConfirm}
          adding={form !== null}
          onBrowse={() => setTab("browse")}
        />
      ) : (
        <RegistryBrowser
          search={search}
          configs={servers.configs}
          onAdd={addFromEntry}
        />
      )}
    </div>
  );
}

function Tab({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      role="tab"
      aria-selected={selected}
      className={`mcp-tab${selected ? " sel" : ""}`}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function DismissButton({ onClick }: { onClick: () => void }) {
  return (
    <button className="mcp-err-x" onClick={onClick} aria-label="dismiss">
      <X size={16} />
    </button>
  );
}
