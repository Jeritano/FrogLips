import { useEffect, useState } from "react";
import { Globe } from "lucide-react";
import { api } from "../../lib/tauri-api";
import type { McpTokenStatus } from "../../types";
import { Button, Input, Spinner } from "../ui";
import { deriveName } from "./registry-entry";
import type { ServerForm } from "./server-form";

interface Props {
  form: ServerForm;
  onChange: (form: ServerForm) => void;
  /** A server is being started, stopped or added. */
  busy: boolean;
  onConnect: () => void;
  /** Authorize a remote server in the browser instead of with a token. */
  onConnectInBrowser: () => void;
  onCancel: () => void;
}

/** The form that adds a server, typed by hand or filled in from the registry. */
export function ServerFormPanel({
  form,
  onChange,
  busy,
  onConnect,
  onConnectInBrowser,
  onCancel,
}: Props) {
  const savedToken = useSavedTokenHint(form);

  return (
    <div className="mcp-form">
      <div className="mcp-form-row">
        <label className="mcp-kind">
          <input
            type="radio"
            checked={form.kind === "stdio"}
            onChange={() => onChange({ ...form, kind: "stdio" })}
          />{" "}
          Local (stdio)
        </label>
        <label className="mcp-kind">
          <input
            type="radio"
            checked={form.kind === "remote"}
            onChange={() => onChange({ ...form, kind: "remote" })}
          />{" "}
          Remote (URL)
        </label>
      </div>
      <Input
        placeholder="name"
        value={form.name}
        onChange={(e) => onChange({ ...form, name: e.target.value })}
      />
      {form.kind === "remote" ? (
        <>
          <Input
            placeholder="https://…/mcp endpoint URL"
            value={form.url}
            onChange={(e) => onChange({ ...form, url: e.target.value })}
          />
          <Input
            type="password"
            placeholder="bearer token (optional — or use Connect with browser)"
            value={form.token}
            onChange={(e) => onChange({ ...form, token: e.target.value })}
          />
          {savedToken && (
            <div className="mcp-note" role="status">
              {savedToken}
            </div>
          )}
        </>
      ) : (
        <>
          <Input
            placeholder="command (e.g. npx)"
            value={form.command}
            onChange={(e) => onChange({ ...form, command: e.target.value })}
          />
          <Input
            placeholder="args (space-separated; quote one with spaces, e.g. -y @modelcontextprotocol/server-filesystem ~/dir)"
            value={form.args}
            onChange={(e) => onChange({ ...form, args: e.target.value })}
          />
          <Input
            placeholder='env JSON (optional, e.g. {"API_KEY":"…"})'
            value={form.env}
            onChange={(e) => onChange({ ...form, env: e.target.value })}
          />
          <Input
            placeholder="give as files (variable names, e.g. API_KEY: the server gets API_KEY_FILE)"
            aria-label="MCP server variables given as files"
            value={form.envFiles}
            onChange={(e) => onChange({ ...form, envFiles: e.target.value })}
          />
        </>
      )}
      {form.kind === "stdio" && (
        <div className="mcp-warn">
          ⚠ Local servers run as programs with your full user privileges. Only
          add commands you trust. While one runs, other programs you run,
          approved agent commands included, can read its environment variables.
          For a server that reads a NAME_FILE variable, list NAME under "give as
          files": its value is then written to a private file agent commands
          cannot read.
        </div>
      )}
      <div className="mcp-form-actions">
        <Button size="sm" variant="primary" onClick={onConnect} disabled={busy}>
          {busy ? "Connecting…" : "Connect"}
        </Button>
        {form.kind === "remote" && (
          <Button
            size="sm"
            variant="secondary"
            onClick={onConnectInBrowser}
            disabled={busy}
            title="Authorize in your browser — no API key needed (if the server supports OAuth)"
          >
            {busy ? (
              <Spinner label="Authorizing" />
            ) : (
              <>
                <Globe size={16} /> Connect with browser
              </>
            )}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** What happens to a token saved before, for the name and address typed. */
function useSavedTokenHint(form: ServerForm): string | null {
  const [status, setStatus] = useState<McpTokenStatus | null>(null);
  const name = form.kind === "remote" ? form.name : "";
  const url = form.kind === "remote" ? form.url.trim() : "";
  useEffect(() => {
    setStatus(null);
    if (!url) return;
    let cancelled = false;
    const t = setTimeout(() => {
      api
        .mcpRemoteTokenStatus(deriveName(name.trim() || "server"), url)
        .then((st) => {
          if (!cancelled) setStatus(st);
        })
        .catch(() => undefined);
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [name, url]);
  return tokenHint(status);
}

/** Hint shown under the token field about a token saved under this name. */
function tokenHint(st: McpTokenStatus | null): string | null {
  if (!st) return null;
  switch (st.state) {
    case "match":
      return `A token saved for ${st.host ?? "this server"} will be used. Paste a new one to replace it.`;
    case "other":
      return `A token saved under this name belongs to ${st.host ?? "another server"} and will not be sent here.`;
    case "unbound":
      return "A token saved by an older version will not be sent. Paste it again if this server needs one.";
    default:
      return null;
  }
}
