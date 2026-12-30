import { useRef } from "react";
import { X } from "lucide-react";
import { isBackdropClick } from "../../lib/backdrop";
import { revealedLabels } from "../../lib/hidden-text";
import { useModalA11y } from "../../lib/use-modal-a11y";
import type { ClaudeSkillRow } from "../../types";
import { VisibleText } from "../VisibleText";

/** Minimal read-only body viewer for a skill (name + source + body_md). */
export function SkillBodyViewer({
  skill,
  onClose,
}: {
  skill: ClaudeSkillRow;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open: true, onClose, containerRef: ref });
  return (
    <div
      className="cs-body-overlay"
      data-testid="st-skill-body-viewer"
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
    >
      <div
        className="cs-body-box"
        role="dialog"
        aria-modal="true"
        aria-label={`Body for ${skill.name}`}
        ref={ref}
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
            <code className="cs-body-meta-path" title={revealedLabels(skill.source_path)}>
              <VisibleText text={skill.source_path} />
            </code>
          </div>
        </div>
        <pre className="cs-body-pre">
          <VisibleText text={skill.body_md} />
        </pre>
      </div>
    </div>
  );
}
