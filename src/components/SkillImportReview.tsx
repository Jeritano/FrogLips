import { useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { api } from "../lib/tauri-api";
import { useModalA11y } from "../lib/use-modal-a11y";
import { diffLines } from "../lib/text-diff";
import { countHiddenChars } from "../lib/hidden-text";
import { VisibleText } from "./VisibleText";
import type { ClaudeSkillPreview, ClaudeSkillRow } from "../types";
import { isBackdropClick } from "../lib/backdrop";

/**
 * Review step for importing or re-importing a Claude Skill. Shows the parsed
 * SKILL.md (and, when it replaces a stored skill, what changed) before
 * anything is written. The import is bound to the reviewed file's hash, so a
 * file edited after review is refused.
 */
export function SkillImportReview({
  folder,
  expectedName,
  onDone,
  onCancel,
}: {
  folder: string;
  /** Set for a re-import: the file must still name this skill. */
  expectedName?: string;
  onDone: (row: ClaudeSkillRow) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<ClaudeSkillPreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // An import in progress cannot be cancelled, so Escape waits for it too.
  useModalA11y({
    open: true,
    onClose: () => {
      if (!busy) onCancel();
    },
    containerRef: ref,
  });

  useEffect(() => {
    let alive = true;
    api
      .claudeSkillPreview(folder)
      .then((p) => {
        if (!alive) return;
        if (expectedName && p.name !== expectedName) {
          setErr(
            `This folder's SKILL.md now names the skill "${p.name}", not "${expectedName}". Import it as a new skill instead.`,
          );
          return;
        }
        setPreview(p);
      })
      .catch((e) => alive && setErr(`Could not read the skill: ${e}`));
    return () => {
      alive = false;
    };
  }, [folder, expectedName]);

  const existing = preview?.existing ?? null;
  const oldTools = useMemo(() => {
    try {
      const v = existing?.allowed_tools_json
        ? (JSON.parse(existing.allowed_tools_json) as unknown)
        : null;
      return Array.isArray(v) ? (v as string[]) : null;
    } catch {
      return null;
    }
  }, [existing]);
  const bodyDiff = useMemo(
    () =>
      existing && preview ? diffLines(existing.body_md, preview.body_md) : null,
    [existing, preview],
  );
  // Characters the reviewer cannot see; the agent never receives them.
  const hiddenCount = useMemo(
    () =>
      countHiddenChars(preview?.body_md ?? "") +
      countHiddenChars(preview?.description ?? "") +
      countHiddenChars(preview?.source_path ?? ""),
    [preview],
  );
  const toolsLabel = (t: string[] | null) =>
    t == null ? "no limit declared" : t.length ? t.join(", ") : "none";

  async function confirm() {
    if (!preview) return;
    setBusy(true);
    setErr(null);
    try {
      const row = await api.claudeSkillImport(folder, existing != null, {
        sha256: preview.content_sha256,
        name: expectedName ?? (existing ? preview.name : undefined),
      });
      onDone(row);
    } catch (e) {
      setErr(`Import failed: ${e}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="cs-body-overlay"
      data-testid="claude-skills-import-review"
      onClick={(e) => {
        if (isBackdropClick(e) && !busy) onCancel();
      }}
    >
      <div
        ref={ref}
        className="cs-body-box cs-body-box--wide"
        role="dialog"
        aria-modal="true"
        aria-label="Review skill before import"
      >
        <header className="cs-body-header">
          <h3 className="cs-body-title">
            {existing ? "Review changes · " : "Review skill · "}
            <code>{preview?.name ?? "…"}</code>
          </h3>
          <button
            type="button"
            className="cs-panel-close"
            onClick={onCancel}
            aria-label="Cancel import"
            disabled={busy}
          >
            <X size={16} />
          </button>
        </header>
        {err && (
          <div className="cs-confirm-body" role="alert">
            {err}
          </div>
        )}
        {preview && (
          <>
            <div className="cs-body-meta">
              <div className="cs-body-meta-row">
                <span className="cs-body-meta-label">Folder:</span>
                <span data-testid="skill-review-folder">
                  <VisibleText text={preview.source_path} />
                </span>
              </div>
              <div className="cs-body-meta-row">
                <span className="cs-body-meta-label">Description:</span>
                <span data-testid="skill-review-description">
                  <VisibleText text={preview.description} />
                </span>
              </div>
              {existing && existing.description !== preview.description && (
                <div className="cs-body-meta-row">
                  <span className="cs-body-meta-label">Was:</span>
                  <span>
                    <VisibleText text={existing.description} />
                  </span>
                </div>
              )}
              <div className="cs-body-meta-row">
                <span className="cs-body-meta-label">
                  Tools: <VisibleText text={toolsLabel(preview.allowed_tools)} />
                  {existing &&
                  toolsLabel(oldTools) !== toolsLabel(preview.allowed_tools) ? (
                    <>
                      {" "}
                      (was: <VisibleText text={toolsLabel(oldTools)} />)
                    </>
                  ) : null}
                </span>
              </div>
              <div className="cs-body-meta-note">
                {existing
                  ? existing.pinned
                    ? "This skill is pinned: the new text below will be added to every agent run you start in chat."
                    : "The stored copy will be replaced; its on/off and pin settings are kept."
                  : "New skills start turned off. Turn it on in the list when you are ready to use it."}
              </div>
              {hiddenCount > 0 && (
                <div className="cs-body-meta-note" role="note" data-testid="skill-review-hidden">
                  The skill holds {hiddenCount} hidden character{hiddenCount === 1 ? "" : "s"} (invisible,
                  direction or control marks), marked where they are. They are removed before the
                  agent reads the skill, its folder&apos;s name included.
                </div>
              )}
            </div>
            {existing ? (
              bodyDiff ? (
                <pre className="cs-body-pre" data-testid="skill-review-diff">
                  <VisibleText
                    text={
                      bodyDiff.some((l) => l.kind !== "same")
                        ? bodyDiff
                            .filter((l) => l.kind !== "same")
                            .map((l) => `${l.kind === "add" ? "+ " : "- "}${l.text}`)
                            .join("\n")
                        : "(body unchanged)"
                    }
                  />
                </pre>
              ) : (
                <pre className="cs-body-pre" data-testid="skill-review-body">
                  <VisibleText text={preview.body_md} />
                </pre>
              )
            ) : (
              <pre className="cs-body-pre" data-testid="skill-review-body">
                <VisibleText text={preview.body_md} />
              </pre>
            )}
          </>
        )}
        <div className="cs-body-meta-row">
          <button
            type="button"
            className="agent-confirm-deny"
            onClick={onCancel}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            className="agent-confirm-allow"
            data-testid="skill-review-confirm"
            onClick={() => void confirm()}
            disabled={busy || !preview}
          >
            {busy ? "Importing…" : existing ? "Replace skill" : "Import"}
          </button>
        </div>
      </div>
    </div>
  );
}
