import { Eye, Pin } from "lucide-react";
import type { ClaudeSkillSummary } from "../../types";
import { VisibleText } from "../VisibleText";
import { Switch } from "./Switch";

/** One skill with its buttons. */
export function SkillRow({
  skill: s,
  on,
  onView,
  onTogglePinned,
  onToggle,
}: {
  skill: ClaudeSkillSummary;
  on: boolean;
  onView: () => void;
  onTogglePinned: () => void;
  onToggle: () => void;
}) {
  return (
    <div className="st-row" data-testid={`st-skill-row-${s.name}`}>
      <div className="st-row-main">
        <div className="st-row-title">
          <span className="st-row-name">{s.name}</span>
          {s.pinned && (
            <span className="st-badge st-badge-pinned">
              <Pin size={9} aria-hidden="true" /> pinned
            </span>
          )}
        </div>
        <div className="st-row-desc">
          <VisibleText text={s.description} />
        </div>
      </div>
      <div className="st-row-actions">
        <button
          type="button"
          className="st-iconbtn"
          onClick={onView}
          aria-label={`View ${s.name}`}
          title="View body"
          data-testid={`st-skill-view-${s.name}`}
        >
          <Eye size={15} />
        </button>
        <button
          type="button"
          className={`st-iconbtn${s.pinned ? " is-on" : ""}`}
          onClick={onTogglePinned}
          aria-label={s.pinned ? `Unpin ${s.name}` : `Pin ${s.name}`}
          aria-pressed={s.pinned}
          title={s.pinned ? "Unpin" : "Pin"}
        >
          <Pin size={15} />
        </button>
        <Switch
          on={on}
          onToggle={onToggle}
          label={`${on ? "Disable" : "Enable"} skill ${s.name}`}
          testid={`st-skill-toggle-${s.name}`}
        />
      </div>
    </div>
  );
}
