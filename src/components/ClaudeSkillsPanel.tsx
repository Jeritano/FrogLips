import { useCallback, useEffect, useRef, useState } from "react";
import { Puzzle, X } from "lucide-react";
import { api } from "../lib/tauri-api";
import { announce } from "../lib/announce";
import { logDiag } from "../lib/diagnostics";
import type { ClaudeSkillRow, ClaudeSkillSummary } from "../types";
import { SkillImportReview } from "./SkillImportReview";
import { EmptyState } from "./EmptyState";
import { ErrorBar } from "./ErrorBar";
import { useModalA11y } from "../lib/use-modal-a11y";
import { VisibleText } from "./VisibleText";
import { isBackdropClick } from "../lib/backdrop";

interface Props {
  open: boolean;
  onClose: () => void;
}

/**
 * Claude Skills library panel. Lists every Anthropic-format SKILL.md
 * folder the user has imported into the global library. Chat-mode
 * agents discover skills via `list_claude_skills()` and mount one
 * with `load_claude_skill(name)` at runtime.
 *
 * Feature-detected: the Rust commands are landing in parallel with the
 * UI. When `api.claudeSkillList` is not present, the panel renders the
 * empty state with a hint that the feature isn't available yet instead
 * of crashing on an invoke that resolves to a missing handler.
 *
 * Layout mirrors the workflows `SkillsPanel`:
 *   - Modal overlay with a frosted-glass inner card.
 *   - Header: title + `[+ Import]` + close ×.
 *   - Body: empty state or table (name / desc / source path / chips / actions).
 *   - View-Body sub-modal: full body_md + parsed allowed_tools chips
 *     + Re-import button.
 *   - Delete uses ConfirmDialog with the risk-destructive variant.
 */
export function ClaudeSkillsPanel({ open, onClose }: Props) {
  const supported = "claudeSkillList" in api;

  const [list, setList] = useState<ClaudeSkillSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // View-body sub-modal carries the full row (we need body_md +
  // allowed_tools_json + source_path for the Re-import button).
  const [viewing, setViewing] = useState<ClaudeSkillRow | null>(null);

  // Import / re-import review: every import is shown (and, for a replace,
  // diffed) before anything is written.
  const [review, setReview] = useState<{
    folder: string;
    expectedName?: string;
  } | null>(null);

  const refresh = useCallback(async () => {
    if (!supported) return;
    setLoading(true);
    setErr(null);
    try {
      const rows = await api.claudeSkillList();
      setList(rows);
    } catch (e) {
      setErr(`Load failed: ${e}`);
      logDiag({
        level: "warn",
        source: "claude-skills-panel",
        message: "claudeSkillList failed",
        detail: e,
      });
    } finally {
      setLoading(false);
    }
  }, [supported]);

  useEffect(() => {
    if (!open) return;
    setViewing(null);
    setReview(null);
    void refresh();
  }, [open, refresh]);

  async function onImported(row: ClaudeSkillRow) {
    setReview(null);
    announce(`Imported skill ${row.name}`);
    await refresh();
    // Refresh an open viewer with the stored copy.
    if (viewing && viewing.name === row.name) {
      try {
        const full = await api.claudeSkillGet(row.name);
        if (full) setViewing(full);
      } catch {
        /* best-effort */
      }
    }
  }

  async function onImportClick() {
    if (!supported || review) return;
    let folder: string | null = null;
    try {
      const { open: openDialog } = await import("@tauri-apps/plugin-dialog");
      const res = await openDialog({
        directory: true,
        multiple: false,
        title: "Import Claude Skill folder",
      });
      folder = Array.isArray(res) ? (res[0] ?? null) : res;
    } catch (e) {
      setErr(
        `Folder picker failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }
    if (!folder) return; // user canceled — no-op per spec
    setReview({ folder });
  }

  async function onView(skill: ClaudeSkillSummary) {
    if (!supported) return;
    setErr(null);
    try {
      const full = await api.claudeSkillGet(skill.name);
      if (!full) {
        setErr(`Skill "${skill.name}" no longer exists.`);
        return;
      }
      setViewing(full);
    } catch (e) {
      setErr(`Inspect failed: ${e}`);
    }
  }

  async function onToggleEnabled(skill: ClaudeSkillSummary) {
    if (!supported) return;
    try {
      await api.claudeSkillSetEnabled(skill.name, !skill.enabled);
      announce(
        !skill.enabled
          ? `Enabled skill ${skill.name}`
          : `Disabled skill ${skill.name}`,
      );
      await refresh();
    } catch (e) {
      setErr(`Toggle failed: ${e}`);
    }
  }

  async function onTogglePinned(skill: ClaudeSkillSummary) {
    if (!supported) return;
    try {
      await api.claudeSkillSetPinned(skill.name, !skill.pinned);
      announce(
        !skill.pinned
          ? `Pinned skill ${skill.name}`
          : `Unpinned skill ${skill.name}`,
      );
      await refresh();
    } catch (e) {
      setErr(`Toggle failed: ${e}`);
    }
  }

  function onReimport(skill: ClaudeSkillRow) {
    setReview({ folder: skill.source_path, expectedName: skill.name });
  }

  const overlayRef = useRef<HTMLDivElement>(null);
  useModalA11y({
    open,
    onClose,
    containerRef: overlayRef,
    // Skip autofocus while a sub-modal owns focus — ConfirmDialog and
    // the body viewer each install their own a11y kit and will fight
    // us for the active element otherwise.
    autoFocus: !viewing && !review,
  });

  if (!open) return null;

  return (
    <div
      className="cs-panel-overlay"
      data-testid="claude-skills-panel"
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label="Skills"
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
    >
      <div className="cs-panel-box">
        <header className="cs-panel-header">
          <h2 className="cs-panel-title">Skills</h2>
          <button
            type="button"
            className="cs-panel-import"
            onClick={() => void onImportClick()}
            disabled={!supported || review != null}
            data-testid="claude-skills-import"
          >
            + Import
          </button>
          <button
            type="button"
            className="cs-panel-close"
            onClick={onClose}
            aria-label="Close Skills panel"
            data-testid="claude-skills-close"
          >
            <X size={16} />
          </button>
        </header>

        {err && <ErrorBar message={err} onDismiss={() => setErr(null)} />}

        <div className="cs-panel-body">
          {!supported ? (
            <EmptyState
              icon={<Puzzle size={24} />}
              heading="Skills not yet available"
              sub="(claude skills feature not yet available)"
              data-testid="claude-skills-unsupported"
            />
          ) : list.length === 0 && !loading ? (
            <EmptyState
              icon={<Puzzle size={24} />}
              heading="No Skills imported"
              sub="Import a folder containing a SKILL.md file. You review it before it is saved, and it starts turned off. Once enabled, the agent in chat can call list_claude_skills() and load_claude_skill(name) to use it."
              data-testid="claude-skills-empty"
            />
          ) : (
            <SkillsTable
              skills={list}
              loading={loading}
              onView={onView}
              onToggleEnabled={onToggleEnabled}
              onTogglePinned={onTogglePinned}
            />
          )}
        </div>

        {viewing && (
          <BodyViewer
            skill={viewing}
            onClose={() => setViewing(null)}
            onReimport={() => onReimport(viewing)}
            busy={review != null}
          />
        )}

        {review && (
          <SkillImportReview
            folder={review.folder}
            expectedName={review.expectedName}
            onDone={(row) => void onImported(row)}
            onCancel={() => setReview(null)}
          />
        )}
      </div>
    </div>
  );
}

/* ── Skills table ───────────────────────────────────────────────────────── */

interface TableProps {
  skills: ClaudeSkillSummary[];
  loading: boolean;
  onView: (s: ClaudeSkillSummary) => void;
  onToggleEnabled: (s: ClaudeSkillSummary) => void;
  onTogglePinned: (s: ClaudeSkillSummary) => void;
}

function SkillsTable({
  skills,
  loading,
  onView,
  onToggleEnabled,
  onTogglePinned,
}: TableProps) {
  return (
    <div className="cs-table-wrap">
      <table className="cs-table" data-testid="claude-skills-table">
        <thead>
          <tr>
            <th className="cs-col-name">Name</th>
            <th className="cs-col-desc">Description</th>
            <th className="cs-col-path">Source path</th>
            <th className="cs-col-status">Status</th>
            <th className="cs-col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          {loading && skills.length === 0 && (
            <tr>
              <td colSpan={5} className="cs-table-loading">
                Loading…
              </td>
            </tr>
          )}
          {skills.map((s) => (
            <tr key={s.id} data-testid={`claude-skills-row-${s.name}`}>
              <td className="cs-cell-name" title={s.name}>
                {s.name}
              </td>
              <td className="cs-cell-desc">
                <span className="cs-cell-desc-clamp">{s.description}</span>
              </td>
              <td
                className="cs-cell-path"
                title={s.source_path}
                data-testid={`claude-skills-path-${s.name}`}
              >
                {s.source_path}
              </td>
              <td className="cs-cell-status">
                <span
                  className={
                    s.enabled
                      ? "cs-chip cs-chip-enabled"
                      : "cs-chip cs-chip-disabled"
                  }
                  data-testid={`claude-skills-chip-enabled-${s.name}`}
                >
                  {s.enabled ? "enabled" : "disabled"}
                </span>
                {s.pinned && (
                  <span
                    className="cs-chip cs-chip-pinned"
                    data-testid={`claude-skills-chip-pinned-${s.name}`}
                  >
                    pinned
                  </span>
                )}
              </td>
              <td className="cs-cell-actions">
                <button
                  type="button"
                  className="cs-btn"
                  onClick={() => onView(s)}
                  data-testid={`claude-skills-view-${s.name}`}
                >
                  View body
                </button>
                <button
                  type="button"
                  className="cs-btn"
                  onClick={() => onToggleEnabled(s)}
                  data-testid={`claude-skills-toggle-enabled-${s.name}`}
                >
                  {s.enabled ? "Disable" : "Enable"}
                </button>
                <button
                  type="button"
                  className="cs-btn"
                  onClick={() => onTogglePinned(s)}
                  data-testid={`claude-skills-toggle-pinned-${s.name}`}
                  title={
                    s.pinned
                      ? "Stop adding this skill's full text to agent runs"
                      : "While this skill is enabled, add its full text to every interactive agent run and to every Flow card whose tools include load_claude_skill (its tool limit then applies to those runs)"
                  }
                >
                  {s.pinned ? "Unpin" : "Pin"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ── Body viewer (sub-modal) ────────────────────────────────────────────── */

/**
 * Parse the `allowed_tools_json` string into a list of tool names. The
 * Anthropic SKILL.md frontmatter declares this as a JSON array of
 * strings; we tolerate a missing/empty payload and a malformed string
 * by returning an empty array rather than throwing.
 */
function parseAllowedTools(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === "string");
    }
    return [];
  } catch {
    return [];
  }
}

function BodyViewer({
  skill,
  onClose,
  onReimport,
  busy,
}: {
  skill: ClaudeSkillRow;
  onClose: () => void;
  onReimport: () => void;
  busy: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open: true, onClose, containerRef: ref });
  const tools = parseAllowedTools(skill.allowed_tools_json);
  return (
    <div
      className="cs-body-overlay"
      data-testid="claude-skills-body-viewer"
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
    >
      <div
        ref={ref}
        className="cs-body-box"
        role="dialog"
        aria-modal="true"
        aria-label={`Body for ${skill.name}`}
      >
        <header className="cs-body-header">
          <h3 className="cs-body-title">
            Skill · <code>{skill.name}</code>
          </h3>
          <button
            type="button"
            className="cs-panel-close"
            onClick={onClose}
            aria-label="Close body viewer"
          >
            <X size={16} />
          </button>
        </header>

        <div className="cs-body-meta">
          <div className="cs-body-meta-row">
            <span className="cs-body-meta-label">Source:</span>
            <code
              className="cs-body-meta-path"
              title={skill.source_path}
              data-testid="claude-skills-body-path"
            >
              {skill.source_path}
            </code>
            <button
              type="button"
              className="cs-btn"
              onClick={onReimport}
              disabled={busy}
              data-testid="claude-skills-reimport"
            >
              Re-import
            </button>
          </div>
          {tools.length > 0 && (
            <div className="cs-body-meta-row">
              <span className="cs-body-meta-label">
                Skill expects: {tools.join(", ")}
              </span>
            </div>
          )}
          {tools.length > 0 && (
            <div
              className="cs-body-tools"
              data-testid="claude-skills-allowed-tools"
            >
              {tools.map((t) => (
                <span key={t} className="cs-chip cs-chip-tool">
                  {t}
                </span>
              ))}
            </div>
          )}
          {tools.length > 0 && (
            <div className="cs-body-meta-note">
              Froglips translates these at runtime.
            </div>
          )}
        </div>

        <pre className="cs-body-pre" data-testid="claude-skills-body-md">
          <VisibleText text={skill.body_md} />
        </pre>
      </div>
    </div>
  );
}
