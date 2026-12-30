import { useState } from "react";
import type { McpServerConfig } from "../../types";
import { configFromDraft, EMPTY_DRAFT, type ServerDraft } from "./server-draft";

/** The fields of the form, in order. */
const FIELDS: { key: keyof ServerDraft; label: string; placeholder: string }[] =
  [
    {
      key: "name",
      label: "MCP server name",
      placeholder: "name (letters, digits, - or a single _)",
    },
    {
      key: "command",
      label: "MCP server command",
      placeholder: "command (e.g. npx)",
    },
    {
      key: "args",
      label: "MCP server arguments",
      placeholder:
        "args (space-separated, e.g. -y @modelcontextprotocol/server-filesystem /tmp)",
    },
    {
      key: "env",
      label: "MCP server environment variables as JSON",
      placeholder: 'env as JSON, e.g. {"FOO":"bar"}',
    },
    {
      key: "files",
      label: "MCP server variables given as files",
      placeholder:
        "give as files (variable names, e.g. API_KEY: the server gets API_KEY_FILE)",
    },
  ];

/** The "+ Add MCP server" button and its form. What was typed stays through a
 *  failed start and through Cancel, until the server is added. */
export function AddServer({
  configs,
  starting,
  onAdd,
  setErr,
}: {
  configs: McpServerConfig[];
  starting: boolean;
  /** Start and save the server; true when it was added. */
  onAdd: (cfg: McpServerConfig) => Promise<boolean>;
  setErr: (message: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ServerDraft>(EMPTY_DRAFT);

  async function submit() {
    setErr(null);
    const cfg = configFromDraft(draft, configs);
    if ("error" in cfg) {
      setErr(cfg.error);
      return;
    }
    if (!(await onAdd(cfg))) return;
    setDraft(EMPTY_DRAFT);
    setOpen(false);
  }

  if (!open) {
    return (
      <button className="agent-settings-btn" onClick={() => setOpen(true)}>
        + Add MCP server
      </button>
    );
  }
  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: 6,
        padding: 8,
        background: "var(--surface)",
        display: "flex",
        flexDirection: "column",
        gap: 6,
      }}
    >
      {FIELDS.map(({ key, label, placeholder }) => (
        <input
          key={key}
          placeholder={placeholder}
          aria-label={label}
          value={draft[key]}
          onChange={(e) => {
            const { value } = e.target;
            setDraft((d) => ({ ...d, [key]: value }));
          }}
          style={inputStyle}
        />
      ))}
      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
        ⚠ This command runs with full user privileges. Only add servers you
        trust. While it runs, other programs you run, commands the agent runs
        included, can read its environment variables: give it only the tokens it
        needs. For a server that reads a NAME_FILE variable, list NAME under
        "give as files": its value is then written to a private file agent
        commands cannot read, and only the path is in the environment.
      </div>
      <div style={{ display: "flex", gap: 4 }}>
        <button
          className="agent-settings-btn"
          disabled={starting}
          onClick={() => void submit()}
        >
          Add & start
        </button>
        <button
          className="agent-settings-btn"
          onClick={() => {
            setOpen(false);
            setErr(null);
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  background: "var(--bg)",
  color: "var(--text)",
  border: "1px solid var(--border)",
  borderRadius: 4,
  padding: "4px 6px",
  fontSize: 12,
  fontFamily: "inherit",
};
