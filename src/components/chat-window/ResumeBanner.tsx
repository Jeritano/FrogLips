import { memo } from "react";
import { ChevronDown, ChevronRight, Play } from "lucide-react";
import { loadRunSettings } from "../../lib/run-settings";
import type { RunCheckpoint } from "../../lib/tauri-api";

/**
 * One line for a turn of the interrupted run. An assistant turn that called
 * tools is stored as JSON (`{ content, tool_calls }`) and shown as its text
 * plus the names of the tools; anything else as the start of its text.
 */
function summarizeResumeTurn(content: string): string {
  const collapse = (s: string) =>
    s.replace(/\s+/g, " ").trim().slice(0, 140) || "(no text)";
  if (content.startsWith("{")) {
    try {
      const env = JSON.parse(content) as {
        content?: unknown;
        tool_calls?: Array<{ function?: { name?: string } }>;
      };
      if (Array.isArray(env.tool_calls) && env.tool_calls.length > 0) {
        const names = env.tool_calls
          .map((c) => c.function?.name)
          .filter((n): n is string => typeof n === "string")
          .join(", ");
        const prelude =
          typeof env.content === "string" && env.content.trim()
            ? `${collapse(env.content)} → `
            : "";
        return `${prelude}called ${names || "tool"}`;
      }
    } catch {
      // Fall through to plain text.
    }
  }
  return collapse(content);
}

/**
 * Offers to go on with an agent run that was interrupted in this chat. Folded
 * at first; opened, it shows what the run already did. It goes on only when
 * the user clicks Resume, and only with a model on this Mac: a cloud route
 * bills per turn, so a resume could bill turns twice.
 */
export const ResumeBanner = memo(function ResumeBanner({
  ckpt,
  open,
  busy,
  canResume,
  localBackend,
  onToggleReview,
  onResume,
  onDismiss,
}: {
  ckpt: RunCheckpoint;
  open: boolean;
  busy: boolean;
  canResume: boolean;
  localBackend: boolean;
  onToggleReview: () => void;
  onResume: () => void;
  onDismiss: () => void;
}) {
  // The tools it used, each named once, in the order they were first used.
  const toolTurns = ckpt.turns.filter((t) => t.role === "tool");
  const toolNames: string[] = [];
  for (const t of toolTurns) {
    const n = t.tool_name ?? "tool";
    if (!toolNames.includes(n)) toolNames.push(n);
  }
  const when = ckpt.updated_at
    ? new Date(ckpt.updated_at * 1000).toLocaleString()
    : "an earlier session";
  return (
    <div className="resume-banner" data-testid="resume-banner">
      <div className="resume-banner-head">
        <span className="resume-banner-icon">
          <Play size={16} />
        </span>
        <strong>Unfinished agent run</strong>
        <span className="resume-banner-meta">
          {ckpt.turns.length} turn{ckpt.turns.length === 1 ? "" : "s"}
          {toolTurns.length > 0
            ? ` · ${toolTurns.length} tool call${toolTurns.length === 1 ? "" : "s"}`
            : ""}{" "}
          · last active {when}
        </span>
        <button
          type="button"
          className="resume-review-toggle"
          data-testid="resume-review-toggle"
          onClick={onToggleReview}
          aria-expanded={open}
        >
          {open ? "Hide details" : "Review"}
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      </div>

      {open && (
        <div className="resume-review-body" data-testid="resume-review-body">
          <div className="resume-review-note">
            This run was interrupted before it finished. Resuming continues from
            where it left off — the work below is treated as already-done history
            and is <strong>not</strong> repeated. The model is asked to re-check
            any file it touched before editing again, in case it changed since.
          </div>
          {toolNames.length > 0 && (
            <div>
              <span className="resume-tools-label">Tools used: </span>
              {toolNames.map((n) => (
                <code key={n} className="resume-tool-chip">
                  {n}
                </code>
              ))}
            </div>
          )}
          <ol className="resume-turn-list" data-testid="resume-turn-list">
            {ckpt.turns.map((t) => (
              <li key={t.turn_index}>
                <span className="resume-turn-role">
                  {t.role === "tool"
                    ? `tool result${t.tool_name ? ` (${t.tool_name})` : ""}`
                    : "assistant"}
                  :{" "}
                </span>
                {summarizeResumeTurn(t.content)}
              </li>
            ))}
          </ol>
          <div className="resume-review-note" data-testid="resume-run-settings">
            {(() => {
              const saved = loadRunSettings(ckpt.run_id);
              if (!saved)
                return "This run's original settings were not recorded; it resumes with your current tool settings.";
              const tools =
                saved.allowlist.length === 0
                  ? "all tools"
                  : saved.allowlist.join(", ");
              return `Resumes with the limits it started under (narrowed further by your current settings): ${tools}${saved.dryRun ? "; dry-run" : ""}${saved.presetName ? `; preset ${saved.presetName}` : ""}${saved.workspace ? `; workspace ${saved.workspace}` : ""}.`;
            })()}
          </div>
        </div>
      )}

      {!localBackend && (
        <div className="resume-cloud-note" data-testid="resume-cloud-note">
          Resume is available on local backends only (Ollama or MLX). Cloud
          routes bill per turn, so resuming one could silently re-bill — switch
          to a local model to resume this run.
        </div>
      )}

      <div className="resume-actions">
        <button
          type="button"
          className="resume-confirm-btn"
          data-testid="resume-confirm"
          onClick={onResume}
          disabled={busy || !canResume}
          title={
            canResume
              ? "Continue this run from its checkpoint"
              : localBackend
                ? "Turn on Agent mode to resume"
                : "Switch to a local backend to resume"
          }
        >
          <Play size={14} /> Resume run
        </button>
        <button
          type="button"
          className="resume-dismiss-btn"
          data-testid="resume-dismiss"
          onClick={onDismiss}
          disabled={busy}
          title="Discard this checkpoint — it won't be offered again"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
});
