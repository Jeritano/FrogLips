import { lazy, Suspense, useState } from "react";
import { McpSettings } from "./McpSettings";
import { CustomBackendsSettings } from "./CustomBackendsSettings";
import { ErrorBar } from "./ErrorBar";
import { WriteFoldersRow } from "./WriteFoldersRow";
import {
  useSettingsField,
  useUpdateSettings,
} from "../contexts/SettingsContext";
import type { AgentSettings } from "../hooks/useAgentSettings";
import { api } from "../lib/tauri-api";
import {
  SYNTAX_THEMES,
  getSyntaxTheme,
  setSyntaxTheme,
  type SyntaxThemeId,
} from "../lib/syntax-theme";
import {
  BUBBLE_COLORS,
  getBubbleColor,
  setBubbleColor,
} from "../lib/bubble-color";
import { ALL_MCP_TOOLS } from "../lib/agent-loop/allowlist";
import { TOOL_REGISTRY } from "../lib/agent-loop/tool-registry";

// AuditLog only renders inside the agent-settings disclosure (gear icon
// while agent mode is on). Lazy-loaded so first paint of the chat
// surface doesn't pay for the datastore helpers.
//
// RagPanel used to live here too but moved to its own top-level
// Knowledge view (sidebar) for discoverability — see KnowledgeView.tsx.
// Agents and workflows that need the corpus library now point users to
// the sidebar Knowledge entry instead of the chat-agent gear.
const AuditLog = lazy(() =>
  import("./AuditLog").then((m) => ({ default: m.AuditLog })),
);

const ALL_TOOL_NAMES = [
  "read_file",
  "list_dir",
  "search_files",
  "file_exists",
  "run_shell",
  "write_file",
  "edit_file",
  "multi_edit",
  "git_status",
  "git_diff",
  "git_log",
  "git_show",
  "git_branches",
  "git_commit",
  "web_fetch",
  "web_search",
  "read_pdf",
  "screenshot",
  "clipboard_get",
  "clipboard_set",
  "open_app",
  "open_result",
  "show_notification",
  "applescript_run",
  "http_request",
  "find_definition",
  "find_references",
  "format_code",
  "task_create",
  "task_status",
  "task_list",
  "task_cancel",
  "ask_user",
  "spawn_subagent",
  "await_subagents",
  "list_subagents",
] as const;

/**
 * Curated, low-risk tool subset surfaced in Simple mode (W5B). These are the
 * read-only / inspect-only tools a beginner reaches for first; the full
 * tool grid (writes, shell, subagents, AppleScript, …) stays one click away
 * behind the "Advanced" expander, so nothing is removed — only de-emphasized.
 */
const SIMPLE_TOOL_NAMES: readonly string[] = [
  "read_file",
  "list_dir",
  "search_files",
  "file_exists",
  "web_fetch",
  "web_search",
  "read_pdf",
] as const;

interface Props {
  agent: AgentSettings;
  workspaceRoot: string | null;
  workspaceErr: string | null;
  /** Optional dismiss callback for the workspace error
   *  added so this surface uses the shared ErrorBar component with a real
   *  close button instead of a sticky inline string. */
  onDismissWorkspaceErr?: () => void;
  updateMsg: string | null;
  onChooseWorkspace: () => void;
  onClearWorkspace: () => void;
  onCheckUpdates: () => void;
}

/**
 * Agent-mode settings disclosure (the gear panel). Workspace picker, session
 * approvals, dry-run, tool allowlist grid, approved shell prefixes, updater
 * and the lazy MCP / RAG / AuditLog panels. Extracted verbatim from ChatWindow.
 */
export function AgentSettingsPanel({
  agent,
  workspaceRoot,
  workspaceErr,
  onDismissWorkspaceErr,
  updateMsg,
  onChooseWorkspace,
  onClearWorkspace,
  onCheckUpdates,
}: Props) {
  const [syntaxTheme, setSyntaxThemeState] = useState<SyntaxThemeId>(() =>
    getSyntaxTheme(),
  );
  const [bubbleColor, setBubbleColorState] = useState<string | null>(() =>
    getBubbleColor(),
  );
  // Simple mode (W5B). Default OFF (advanced/today's behavior): absent/null and
  // false both resolve to false, so existing users keep the full UI.
  const simpleMode = useSettingsField((s) => s?.simple_mode === true);
  const updateSettings = useUpdateSettings();
  // Gated macOS Computer Use. Default OFF. Enabling it also nudges the
  // Accessibility grant (cu_* tools silently no-op without it); status is shown
  // inline. `cuPerm` is null until checked, then the live grant state.
  const computerUse = useSettingsField((s) => s?.computer_use_enabled === true);
  const [cuPerm, setCuPerm] = useState<boolean | null>(null);
  const checkCuPerm = async (prompt: boolean) => {
    try {
      setCuPerm(await api.agentCuCheckPermission(prompt));
    } catch {
      setCuPerm(false);
    }
  };
  const onToggleComputerUse = async (checked: boolean) => {
    await updateSettings({ computer_use_enabled: checked });
    if (checked) void checkCuPerm(true);
    else setCuPerm(null);
  };
  // In simple mode the dense tool grid + advanced knobs collapse behind this
  // expander. Nothing is removed — only hidden until the user opts in.
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Whether the advanced disclosure (full grid + session-approval / dry-run /
  // shell-prefix rows) is rendered. Always on in advanced mode; gated behind
  // the expander in simple mode. The curated short grid uses the SAME allowlist
  // machinery, so toggles stay reachable + reversible across both views.
  const showAdvanced = !simpleMode || advancedOpen;
  // Widen to `readonly string[]` so the ternary doesn't produce a union of a
  // const tuple + a string[] (whose `.map` signatures TS won't unify).
  const gridTools: readonly string[] = showAdvanced
    ? ALL_TOOL_NAMES
    : SIMPLE_TOOL_NAMES;
  // An empty allowlist means every tool. Unticking one then has to list all
  // the others, including MCP tools and those the grid does not show.
  const toggleTool = (name: string) => {
    if (agent.allowlist.length === 0) {
      for (const d of TOOL_REGISTRY) {
        if (d.name !== name) agent.toggleAllowed(d.name);
      }
      agent.toggleAllowed(ALL_MCP_TOOLS);
      return;
    }
    // Removing the last one would leave the empty list, which allows all.
    if (agent.allowlist.length === 1 && agent.allowlist[0] === name) return;
    agent.toggleAllowed(name);
  };
  return (
    <div className="agent-settings" data-testid="agent-settings-panel">
      <div className="agent-settings-row">
        <span className="agent-settings-label">Mode:</span>
        <div
          className="agent-mode-switch"
          role="radiogroup"
          aria-label="Agent settings complexity"
        >
          <button
            type="button"
            role="radio"
            aria-checked={simpleMode}
            data-testid="agent-mode-simple"
            className={`agent-settings-btn${simpleMode ? " armed" : ""}`}
            onClick={() => {
              void updateSettings({ simple_mode: true });
            }}
          >
            Simple
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={!simpleMode}
            data-testid="agent-mode-advanced"
            className={`agent-settings-btn${!simpleMode ? " armed" : ""}`}
            onClick={() => {
              void updateSettings({ simple_mode: false });
            }}
          >
            Advanced
          </button>
        </div>
        <span className="agent-settings-hint">
          {simpleMode
            ? "Beginner view — shows a short list of reading and web tools; this does not limit what the agent can use. Switch to Advanced for more tools and settings."
            : "Full controls: the tool list, dry-run, session approvals."}
        </span>
      </div>
      <div className="agent-settings-row">
        <span
          className="agent-settings-label"
          title="The folder the agent's file tools read and write in, and where its shell commands start — not the app or project identity. Set… changes it; Use home folder clears it. Changing it also ends the session approvals below."
        >
          Agent workspace:
        </span>
        <code className="agent-settings-value">
          {workspaceRoot ?? "(home folder — default)"}
        </code>
        <button className="agent-settings-btn" onClick={onChooseWorkspace}>
          Set…
        </button>
        {workspaceRoot && (
          <button className="agent-settings-btn" onClick={onClearWorkspace}>
            Use home folder
          </button>
        )}
      </div>
      {!workspaceRoot && (
        <div className="agent-settings-row">
          <span className="agent-settings-hint">
            No workspace set: the agent's file tools work in your home folder,
            minus protected system and credential paths such as ~/.ssh and
            ~/.aws. Set a workspace to narrow them to a single project.
          </span>
        </div>
      )}
      <ErrorBar
        message={workspaceErr}
        onDismiss={onDismissWorkspaceErr ?? (() => undefined)}
      />
      <WriteFoldersRow />
      {showAdvanced && (
        <div className="agent-settings-row">
          <span className="agent-settings-label">
            Approve all this session:
          </span>
          <label>
            <input
              type="checkbox"
              checked={agent.approveAllShell}
              onChange={(e) => agent.setApproveAllShell(e.target.checked)}
            />
            shell (routine commands only)
          </label>
          <label>
            <input
              type="checkbox"
              checked={agent.approveAllWrite}
              onChange={(e) => agent.setApproveAllWrite(e.target.checked)}
            />
            writes/edits
          </label>
        </div>
      )}
      {showAdvanced && (
        <div className="agent-settings-row">
          <span className="agent-settings-label">Safety:</span>
          <label data-testid="agent-dry-run-toggle">
            <input
              type="checkbox"
              checked={agent.dryRun}
              onChange={(e) => agent.setDryRun(e.target.checked)}
            />
            Dry-run mode
          </label>
          <span className="agent-settings-hint">
            Side-effectful tools report what they would do without executing.
          </span>
        </div>
      )}
      {showAdvanced && (
        <div className="agent-settings-row">
          <span className="agent-settings-label">Testing:</span>
          <label data-testid="agent-test-before-done-toggle">
            <input
              type="checkbox"
              checked={agent.testBeforeDone}
              onChange={(e) => agent.setTestBeforeDone(e.target.checked)}
            />
            Run the project's tests before finishing
          </label>
          <span className="agent-settings-hint">
            After the agent changes files, it has to fix what fails. The test
            command asks like any other.
          </span>
        </div>
      )}
      {showAdvanced && (
        <div className="agent-settings-row" data-testid="computer-use-row">
          <span className="agent-settings-label">Computer Use:</span>
          <label>
            <input
              type="checkbox"
              checked={computerUse}
              onChange={(e) => void onToggleComputerUse(e.target.checked)}
            />
            Let the agent see the screen and control the mouse &amp; keyboard
          </label>
          {computerUse && (
            <button
              type="button"
              className="agent-settings-btn"
              onClick={() => void checkCuPerm(true)}
            >
              {cuPerm === null
                ? "Check Accessibility permission"
                : cuPerm
                  ? "Accessibility ✓ granted"
                  : "Grant Accessibility…"}
            </button>
          )}
          <span className="agent-settings-hint">
            Off by default. Mouse and keyboard actions need macOS
            Accessibility, and screenshots need Screen Recording (System
            Settings → Privacy &amp; Security). Each Computer Use screenshot,
            click, drag, scroll, typing or key-press action asks for
            confirmation, each time. Screenshots go to the
            model you are using: with a cloud model (Ollama Cloud, OpenRouter,
            a remote custom backend) each one is sent to that provider. macOS
            keeps the Accessibility and Screen Recording permissions until you
            remove them in System Settings → Privacy &amp; Security; remove
            them when you stop using Computer Use.
          </span>
        </div>
      )}
      <div className="agent-settings-row">
        <span className="agent-settings-label">Allowed tools:</span>
        <span className="agent-settings-hint">
          {agent.allowlist.length === 0
            ? simpleMode && !advancedOpen
              ? "(none switched off; showing reading and web tools)"
              : "(none switched off; the preset decides which ones it offers)"
            : `${agent.allowlist.length} selected`}
        </span>
      </div>
      <div className="agent-tool-grid">
        {gridTools.map((n) => {
          const enabled =
            agent.allowlist.length === 0 || agent.allowlist.includes(n);
          return (
            <label
              key={n}
              className={`agent-tool-pill ${enabled ? "on" : "off"}`}
            >
              <input
                type="checkbox"
                checked={enabled}
                onChange={() => toggleTool(n)}
              />
              {n}
            </label>
          );
        })}
      </div>
      {agent.allowlist.length > 0 && (
        <button className="agent-settings-btn" onClick={agent.resetAllowlist}>
          Reset to all enabled
        </button>
      )}
      {/* Simple mode: a single expander reveals the full tool grid and the
          advanced rows. Nothing is removed — only one click away. */}
      {simpleMode && (
        <button
          type="button"
          className="agent-settings-btn"
          data-testid="agent-advanced-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          {advancedOpen ? "Hide advanced" : "Advanced…"}
        </button>
      )}
      {showAdvanced && agent.approvedShellPrefixes.length > 0 && (
        <div className="agent-settings-row">
          <span className="agent-settings-label">Approved commands:</span>
          <span className="agent-settings-value">
            {agent.approvedShellPrefixes.join(", ")}
          </span>
          <button
            className="agent-settings-btn"
            onClick={() => agent.setApprovedShellPrefixes([])}
          >
            Clear
          </button>
        </div>
      )}
      <div className="agent-settings-row">
        <span className="agent-settings-label">Updates:</span>
        <button className="agent-settings-btn" onClick={onCheckUpdates}>
          Check now
        </button>
        {updateMsg && <span className="agent-settings-hint">{updateMsg}</span>}
      </div>
      <div className="agent-settings-row">
        <span className="agent-settings-label">Code colors:</span>
        <select
          className="agent-settings-select"
          value={syntaxTheme}
          aria-label="Code syntax highlight palette"
          onChange={(e) => {
            const id = e.target.value as SyntaxThemeId;
            setSyntaxThemeState(id);
            setSyntaxTheme(id);
          }}
        >
          {SYNTAX_THEMES.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
        <span className="agent-settings-hint">
          Syntax-highlight palette for code blocks. Adapts to light/dark.
        </span>
      </div>
      <div className="agent-settings-row">
        <span className="agent-settings-label">Chat bubble:</span>
        <div
          className="wf-color-row"
          role="radiogroup"
          aria-label="User chat bubble color"
        >
          {BUBBLE_COLORS.map((c) => {
            const selected = (bubbleColor ?? null) === c.value;
            return (
              <button
                key={c.name}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`wf-color-swatch${selected ? " selected" : ""}${c.value === null ? " wf-color-default" : ""}`}
                style={c.value ? { background: c.value } : undefined}
                title={c.name}
                aria-label={c.name}
                onClick={() => {
                  setBubbleColorState(c.value);
                  setBubbleColor(c.value);
                }}
              />
            );
          })}
        </div>
      </div>
      {/* MCP servers, custom backends, and the audit log are power-user
          surfaces — kept out of the simple view until the user expands
          Advanced. They stay fully reachable, just not on the beginner path. */}
      {showAdvanced && (
        <>
          <McpSettings />
          <CustomBackendsSettings />
          <Suspense fallback={<div className="lazy-loading">Loading…</div>}>
            <AuditLog />
          </Suspense>
        </>
      )}
    </div>
  );
}
