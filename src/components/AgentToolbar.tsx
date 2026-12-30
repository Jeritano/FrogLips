import { useCallback, useEffect, useRef, useState } from "react";
import { History, Settings, RotateCcw } from "lucide-react";
import { AccessPicker } from "./AccessPicker";
import { ExportMenu } from "./ExportMenu";
import { api } from "../lib/tauri-api";
import { classifyToolFitness } from "../lib/model-capabilities";
import { useTwoClickConfirm } from "../lib/use-two-click-confirm";
import { useSettingsFieldOptional } from "../contexts/SettingsContext";
import type { AgentSettings } from "../hooks/useAgentSettings";
import type { AgentMetrics, AgentStatus } from "../lib/agent-loop";
import type {
  Conversation,
  ConversationParams,
  Message,
  ProjectPolicy,
} from "../types";
import { paramsAreEmpty } from "../lib/conversation-params";

const COACH_KEY = "agent.coachSeen";

interface Props {
  conversation: Conversation | null;
  messages: Message[];
  agent: AgentSettings;
  agentMode: boolean;
  agentAvailable: boolean;
  agentStatus: AgentStatus;
  agentMetrics: AgentMetrics | null;
  /** Active model id — used to surface a tool-calling fitness hint. */
  activeModel?: string | null;
  isWorking: boolean;
  workspaceRoot: string | null;
  projectPolicy: ProjectPolicy | null;
  convParams: ConversationParams;
  showParamsPanel: boolean;
  showAgentSettings: boolean;
  showExportMenu: boolean;
  onToggleAgent: () => void;
  onToggleParams: () => void;
  onToggleAgentSettings: () => void;
  onToggleToolHistory: () => void;
  onToggleExportMenu: () => void;
  onCloseExportMenu: () => void;
}

/** An undo entry the button may name (from `agent_list_undo`). */
type UndoTop = {
  id: number;
  path: string;
  kind: string;
  moved_from?: string;
};

/**
 * Chat toolbar: export menu, tools/params toggles, the agent-mode switch with
 * preset selector + settings gear, live status/metrics, and — when agent mode
 * is on — always-visible preset + workspace discoverability chips. A one-line
 * coach hint appears once on the agent toggle (dismissal persisted).
 */
/**
 * UI surface for `agent_undo`. Reads the snapshot stack on render, shows
 * "Undo last (filename)" when there's something to revert, and pops via
 * the approval-gated IPC. Stays disabled while empty.
 *
 * Wrapped in `useTwoClickConfirm` so a single
 * misclick can't revert. Same pattern as conversation delete + Fork-from-
 * here. The Rust IPC's approval token is still required; this is the
 * human-facing gate.
 */
function AgentUndoButton({ activity }: { activity: string }) {
  const [topEntry, setTopEntry] = useState<UndoTop | null>(null);
  const [busy, setBusy] = useState(false);
  // Why the last undo did not happen, or what part of it could not be done,
  // shown until the next click.
  const [failure, setFailure] = useState<string | null>(null);
  const [partly, setPartly] = useState<string | null>(null);
  const confirmer = useTwoClickConfirm();
  const refresh = useCallback(async () => {
    try {
      const rows = await api.agentListUndo();
      const top = rows[0] ?? null;
      setTopEntry(top);
      return top;
    } catch {
      setTopEntry(null);
      return null;
    }
  }, []);
  // Re-read as soon as a run moves on: it may have changed another file.
  useEffect(() => {
    void refresh();
  }, [refresh, activity]);
  useEffect(() => {
    // Previously polled every 3s while visible —
    // ~1200 IPC/hour for a UI that only changes when the user issues a
    // mutating agent tool. Bumped to 30s and added an immediate refresh
    // on tab-visibility regain so a backgrounded → foregrounded session
    // sees the current state without waiting for the next tick. A full
    // event-driven push from Rust (`agent-undo-changed`) requires
    // threading AppHandle through ~10 IPC call sites in commands/agent.rs
    // — deferred to a future pass; the 30s tick is the practical floor
    // since the undo button is a passive informational chip, not a
    // primary affordance.
    const onVisChange = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisChange);
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 30000);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, [refresh]);
  // Shown as text beside the button, whatever entry is on top now (the
  // refused one may have been dropped), until dismissed or the next undo.
  const partlyNote = partly ? (
    <span
      className="agent-status-pill agent-undo-failure"
      role="status"
      data-testid="agent-undo-partly"
      title={`Undo done in part: ${partly}`}
    >
      Undo done in part: {partly}
      <button
        type="button"
        className="agent-undo-failure-dismiss"
        aria-label="Dismiss"
        onClick={() => setPartly(null)}
      >
        ×
      </button>
    </span>
  ) : null;
  const failureNote = failure ? (
    <span
      className="agent-status-pill agent-undo-failure"
      role="status"
      data-testid="agent-undo-failure"
      title={`Undo did not happen: ${failure}`}
    >
      Undo did not happen: {failure}
      <button
        type="button"
        className="agent-undo-failure-dismiss"
        aria-label="Dismiss"
        onClick={() => setFailure(null)}
      >
        ×
      </button>
    </span>
  ) : null;
  if (!topEntry) {
    return (
      <>
        <button
          type="button"
          className="agent-settings-btn"
          title="Nothing to undo — no agent file changes recorded yet"
          disabled
        >
          <RotateCcw size={16} /> Undo (none)
        </button>
        {failureNote}
        {partlyNote}
      </>
    );
  }
  const base = topEntry.path.split("/").pop() ?? topEntry.path;
  // Armed for the entry the button names: a newer change on top disarms it,
  // and the native side reverts that entry or nothing.
  const shownId = topEntry.id;
  const key = String(shownId);
  const armed = confirmer.armed === key;
  const what = topEntry.moved_from
    ? `${topEntry.kind} (move ${topEntry.path} back to ${topEntry.moved_from})`
    : `${topEntry.kind} of ${topEntry.path}`;
  // Read the list again first, so the button never arms or acts for an entry
  // it was not showing.
  const ifStillTop = async (go: () => void) => {
    const top = await refresh();
    if (top?.id === shownId) go();
  };
  return (
    <>
      <button
        type="button"
        className={`agent-settings-btn${armed ? " armed" : ""}`}
        title={
          armed ? `Click again to revert ${what}` : `Revert ${what}`
        }
        data-testid="agent-undo-btn"
        disabled={busy}
        onClick={() => {
          setFailure(null);
          setPartly(null);
          const revert = async () => {
            setBusy(true);
            try {
              const done = await api.agentUndoLast(shownId);
              if (done?.note) setPartly(done.note);
            } catch (err) {
              // The reason says whether the entry stays for another try.
              setFailure(err instanceof Error ? err.message : String(err));
            } finally {
              await refresh();
              setBusy(false);
            }
          };
          if (armed) {
            confirmer.request(key, () => void ifStillTop(() => void revert()));
          } else {
            void ifStillTop(() => confirmer.request(key, () => {}));
          }
        }}
      >
        {busy ? (
          "Reverting…"
        ) : armed ? (
          "Click again to confirm"
        ) : (
          <>
            <RotateCcw size={16} /> Undo {base}
          </>
        )}
      </button>
      {failureNote}
      {partlyNote}
    </>
  );
}

/** mm:ss for the live run clock. Minutes don't wrap at an hour (90:12). */
function formatRunClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mm = Math.floor(totalSec / 60);
  const ss = totalSec % 60;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

/**
 * Best-effort "which tool is executing right now". The runner pushes the
 * assistant turn (with its tool_calls) via onUpdate BEFORE flipping status
 * to "tool", then appends one role:"tool" result per call as each finishes —
 * so walking back from the tail and counting settled results indexes the
 * call currently in flight. Returns null when the tail isn't a tool turn
 * (e.g. a plain assistant reply landed but status hasn't flipped yet).
 */
function currentToolName(messages: Message[]): string | null {
  let settled = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "tool") {
      settled++;
      continue;
    }
    if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
      // Clamp: between "last result landed" and "status flips back to
      // thinking" settled can equal the call count — keep showing the last.
      const idx = Math.min(settled, m.tool_calls.length - 1);
      return m.tool_calls[idx]?.function?.name ?? null;
    }
    return null;
  }
  return null;
}

/**
 * Live run-status pill. Was a static "Thinking…/Running tool…" label — on a
 * long run that's zero signal of progress. Now shows the executing
 * tool's name, "iter N" from the streamed metrics, and an elapsed mm:ss
 * clock; hover lists per-tool call counts for the run (runner aggregates
 * them in `metrics.toolStats`, reset at run start by useChatSend).
 */
function AgentRunPill({
  status,
  metrics,
  messages,
}: {
  status: AgentStatus;
  metrics: AgentMetrics | null;
  messages: Message[];
}) {
  const running = status === "thinking" || status === "tool";
  const [elapsedMs, setElapsedMs] = useState(0);
  // Run start, mount-scoped. Null while not running so the next run (status
  // re-enters thinking/tool without an unmount) restarts the clock at 00:00.
  const startRef = useRef<number | null>(null);
  useEffect(() => {
    if (!running) {
      startRef.current = null;
      return;
    }
    if (startRef.current == null) {
      startRef.current = Date.now();
      setElapsedMs(0);
    }
    const id = setInterval(() => {
      if (startRef.current != null) setElapsedMs(Date.now() - startRef.current);
    }, 1000);
    return () => clearInterval(id);
  }, [running]);

  const toolName = status === "tool" ? currentToolName(messages) : null;
  const label =
    status === "thinking"
      ? "Thinking…"
      : status === "tool"
        ? (toolName ?? "Running tool…")
        : status === "done"
          ? "Done"
          : "Error";

  // Per-tool breakdown for the hover tooltip, busiest tool first.
  const stats = metrics?.toolStats ?? {};
  const statLines = Object.entries(stats)
    .sort((a, b) => b[1].count - a[1].count)
    .map(
      ([name, s]) =>
        `${name} ×${s.count}${s.errors > 0 ? ` (${s.errors} err)` : ""}`,
    );
  const title =
    statLines.length > 0
      ? `Tool calls this run:\n${statLines.join("\n")}`
      : "No tool calls yet this run";

  return (
    <span
      className={`agent-status-pill status-${status}`}
      data-testid="agent-run-pill"
      title={title}
    >
      {label}
      {metrics && ` · iter ${metrics.iterations}`}
      {` · ${formatRunClock(elapsedMs)}`}
    </span>
  );
}

export function AgentToolbar(props: Props) {
  const {
    conversation,
    messages,
    agent,
    agentMode,
    agentAvailable,
    agentStatus,
    agentMetrics,
    activeModel,
    isWorking,
    workspaceRoot,
    projectPolicy,
    convParams,
    showParamsPanel,
    showAgentSettings,
    showExportMenu,
    onToggleAgent,
    onToggleParams,
    onToggleAgentSettings,
    onToggleToolHistory,
    onToggleExportMenu,
    onCloseExportMenu,
  } = props;

  // Simple mode (W5B). Default OFF (advanced/today's behavior). When ON, the
  // per-conversation "Params" advanced toggle is hidden from the toolbar — it's
  // an advanced knob; the agent gear still exposes everything via the panel.
  // Provider-optional read so the standalone AgentToolbar unit test (no
  // <SettingsProvider>) still renders; in the app it always sits inside one.
  const simpleMode = useSettingsFieldOptional((s) => s?.simple_mode === true);

  // Only surface a hint when the active model is KNOWN-WEAK at tool calling —
  // good/untested stay silent (calm, no false alarms). Steers the user toward a
  // model that will succeed before they hit a wall.
  const toolFitnessWeak =
    agentMode && classifyToolFitness(activeModel) === "weak";

  const [coachSeen, setCoachSeen] = useState(() => {
    try {
      return localStorage.getItem(COACH_KEY) === "true";
    } catch {
      return true;
    }
  });

  // Dismiss the coach hint the first time the user actually enables agent mode.
  useEffect(() => {
    if (agentMode && !coachSeen) {
      setCoachSeen(true);
      try {
        localStorage.setItem(COACH_KEY, "true");
      } catch {
        /* ignore */
      }
    }
  }, [agentMode, coachSeen]);

  // Default scope when no workspace is set is the user's HOME folder (minus the
  // protected credential/system denylist) — NOT the full filesystem. The Rust
  // gate (`agent/workspace.rs`) confines reads/writes to $HOME
  // on a fresh install, so the chip must say so rather than implying the agent
  // can roam the whole disk. Setting a workspace narrows it further.
  const workspaceLabel = workspaceRoot
    ? (workspaceRoot.split(/[\\/]/).filter(Boolean).pop() ?? workspaceRoot)
    : "home folder";

  return (
    <div className="agent-toolbar">
      {/* Mount ExportMenu only when a real
          conversation is selected. The previous `conversation as
          Conversation` cast silenced TS but passed `null` through to
          ExportMenu's typed prop — the disabled-state branch was the
          only thing keeping it from runtime-crashing on a null deref. */}
      {conversation && (
        <ExportMenu
          conversation={conversation}
          messages={messages}
          open={showExportMenu}
          onToggle={onToggleExportMenu}
          onClose={onCloseExportMenu}
          disabled={messages.length === 0}
        />
      )}
      <button
        className="agent-toggle"
        onClick={onToggleToolHistory}
        disabled={messages.length === 0}
        title="Expand tool-call history (calls are hidden from the chat)"
      >
        <History size={16} /> History
      </button>
      {/* The per-conversation model-parameter override is an advanced knob —
          hidden in Simple mode (still reachable by switching to Advanced in the
          agent settings panel). Kept visible whenever a non-default param is
          already set so an existing override is never silently stranded. */}
      {(!simpleMode || !paramsAreEmpty(convParams)) && (
        <button
          data-testid="params-toggle"
          className={`agent-toggle ${showParamsPanel ? "active" : ""}`}
          onClick={onToggleParams}
          title="Per-conversation model parameters"
          aria-expanded={showParamsPanel}
        >
          <Settings size={16} /> Params{!paramsAreEmpty(convParams) ? " •" : ""}
        </button>
      )}
      <button
        data-testid="agent-toggle"
        className={`agent-toggle ${agentMode ? "active" : ""}`}
        onClick={onToggleAgent}
        disabled={isWorking || !agentAvailable}
        title={
          agentAvailable
            ? "Toggle agent mode (tool calling)"
            : "Agent mode needs a running model that can use tools. Pick one above and press Start."
        }
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="3" />
          <path d="M19.07 4.93a10 10 0 0 1 0 14.14M4.93 4.93a10 10 0 0 0 0 14.14" />
        </svg>
        Agent
      </button>
      {!coachSeen && agentAvailable && (
        <span className="agent-coach-hint" data-testid="agent-coach-hint">
          ← Enable agent mode for file, shell &amp; web tools
        </span>
      )}
      {agentMode && (
        <select
          data-testid="agent-preset-select"
          className="agent-preset-select"
          value={agent.activePresetId}
          onChange={(e) => agent.selectPreset(e.target.value)}
          disabled={isWorking}
          title={agent.activePreset?.description ?? ""}
        >
          {agent.presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      )}
      {agentMode && <AccessPicker workspaceRoot={workspaceRoot} />}
      {agentMode && (
        <button
          data-testid="agent-settings-gear"
          className="agent-toggle"
          onClick={onToggleAgentSettings}
          disabled={isWorking}
          title="Agent settings"
          aria-label="Agent settings"
          aria-expanded={showAgentSettings}
        >
          <Settings size={16} />
        </button>
      )}
      {/* (Removed the read-only "Preset: X" chip — the preset <select> above
          already shows the active preset; the chip was a duplicate.) */}
      {agentMode && (
        <span
          className="agent-status-pill agent-workspace-chip"
          data-testid="agent-workspace-chip"
          title={
            workspaceRoot
              ? `Agent workspace: ${workspaceRoot}\nThe folder the agent's file tools read and write in, and where its shell commands start — not the app. Open Agent settings → Set… to change it.`
              : "No workspace set — the agent's file tools work in your home folder, minus protected system and credential paths. Set a workspace to narrow them to one project."
          }
        >
          Agent workspace: {workspaceLabel}
        </span>
      )}
      {toolFitnessWeak && (
        <span
          className="agent-status-pill agent-fitness-pill is-weak"
          data-testid="agent-fitness-pill"
          title="This model often narrates or mangles tool calls. For reliable agent runs try a known-good tool-caller: qwen2.5-coder, qwen3, hermes3, mistral-nemo, or a cloud model."
        >
          ⚠ weak at tools
        </span>
      )}
      {agentMode && agentStatus !== "idle" && (
        <AgentRunPill
          status={agentStatus}
          metrics={agentMetrics}
          messages={messages}
        />
      )}
      {agentMode && projectPolicy && (
        <span
          className="agent-status-pill policy-pill"
          data-testid="agent-policy-chip"
          title={`Project policy active${projectPolicy.source_path ? ` (${projectPolicy.source_path})` : ""}${
            projectPolicy.inherited_from?.length
              ? `\nDeny rules also from: ${projectPolicy.inherited_from.join(", ")}`
              : ""
          }${projectPolicy.notes ? `\n\n${projectPolicy.notes}` : ""}`}
        >
          Policy: project
          {projectPolicy.notes
            ? ` — ${projectPolicy.notes.slice(0, 40)}${projectPolicy.notes.length > 40 ? "…" : ""}`
            : ""}
        </span>
      )}
      {agentMetrics &&
        agentMode &&
        (() => {
          const fmt = (ms: number) =>
            ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
          const tok = agentMetrics.promptTokens + agentMetrics.completionTokens;
          return (
            <span
              className="agent-metrics"
              title={`${agentMetrics.iterations} iterations · ${agentMetrics.toolCalls} tool calls · ${Math.round(agentMetrics.totalLlmMs)}ms LLM · ${Math.round(agentMetrics.totalToolMs)}ms tools · ${agentMetrics.retries} retries · ${agentMetrics.promptTokens} prompt + ${agentMetrics.completionTokens} completion tokens`}
            >
              {agentMetrics.iterations} iter · {agentMetrics.toolCalls} tools ·{" "}
              {fmt(agentMetrics.totalLlmMs)} llm
              {agentMetrics.retries > 0 && ` · ${agentMetrics.retries} retries`}
              {tok > 0 && ` · ${tok.toLocaleString()} tok`}
            </span>
          );
        })()}
      {/* agent_undo had no UI surface — only the model
          could revert its own writes. This button lets the user pop the
          most-recent agent file-write off the snapshot stack without
          asking the model. The Rust IPC is approval-gated so a stray
          click still has to confirm. */}
      {agentMode && (
        <AgentUndoButton activity={`${agentStatus}:${messages.length}`} />
      )}
    </div>
  );
}
