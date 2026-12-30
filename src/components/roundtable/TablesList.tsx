import { Users } from "lucide-react";
import { CollapsibleSidebar } from "../CollapsibleSidebar";
import { EmptyState } from "../EmptyState";
import type { TwoClickConfirm } from "../../lib/use-two-click-confirm";
import { FileNote } from "./FileNote";
import { PRESETS, type Preset } from "./presets";
import { SavedRows, type SavedRow } from "./SavedRows";
import { Topbar } from "./Topbar";

interface Props {
  topbarSlot: HTMLElement | null;
  tables: SavedRow[];
  /** Outcomes no table on the list can show. */
  looseOutcomes: SavedRow[];
  confirmer: TwoClickConfirm;
  fileMsg: string | null;
  onNew: () => void;
  onUseTemplate: (p: Preset) => void;
}

/** Where the page opens: the saved tables, and the templates beside them. */
export function TablesList({
  topbarSlot,
  tables,
  looseOutcomes,
  confirmer,
  fileMsg,
  onNew,
  onUseTemplate,
}: Props) {
  return (
    <>
      <Topbar slot={topbarSlot} className="rt-setup-head" bare>
        <h1 className="topbar-view-title">Roundtable</h1>
        <button
          type="button"
          className="wf-btn wf-btn-primary topbar-action"
          onClick={onNew}
          style={{ marginLeft: "auto" }}
        >
          + New roundtable
        </button>
      </Topbar>

      <div className="wf-picker-main">
        <h2 className="rt-templates-title rt-your-tables">Your roundtables</h2>
        {tables.length === 0 ? (
          <EmptyState
            icon={<Users size={24} />}
            heading="No saved roundtables yet"
            sub="Pick one from the Templates panel on the right, or use + New roundtable to have several models debate or brainstorm a topic."
          />
        ) : (
          <SavedRows rows={tables} confirmer={confirmer} />
        )}
        <FileNote text={fileMsg} />
        {looseOutcomes.length > 0 && (
          <>
            <h2 className="rt-templates-title rt-your-tables">
              Other outcomes
            </h2>
            <SavedRows rows={looseOutcomes} confirmer={confirmer} />
          </>
        )}
      </div>

      <CollapsibleSidebar
        side="right"
        storageKey="table.templates"
        title="Templates"
        collapsedLabel="Templates"
      >
        <p className="rt-templates-sub">
          Drop a cast of personas onto the table and go. Pick one, assign models
          to the seats, and hit Start — tweak anything after.
        </p>
        <div className="rt-template-grid" data-testid="rt-templates">
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className="rt-template-card"
              data-testid={`rt-template-${p.id}`}
              onClick={() => onUseTemplate(p)}
            >
              <span className="rt-template-cat">{p.category}</span>
              <span className="rt-template-name">{p.label}</span>
              <span className="rt-template-summary">{p.summary}</span>
              <span className="rt-template-meta">
                {p.personas.length} seats · {p.maxRounds} rounds →
              </span>
            </button>
          ))}
        </div>
      </CollapsibleSidebar>
    </>
  );
}
