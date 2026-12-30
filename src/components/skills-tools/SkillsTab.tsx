import { useCallback, useMemo, useState } from "react";
import { Puzzle } from "lucide-react";
import { announce } from "../../lib/announce";
import { api } from "../../lib/tauri-api";
import type { ClaudeSkillRow, ClaudeSkillSummary } from "../../types";
import { EmptyState } from "../EmptyState";
import { SkillImportReview } from "../SkillImportReview";
import { ALL, CategoryChips } from "./CategoryChips";
import { matches } from "./matches";
import { SkillBodyViewer } from "./SkillBodyViewer";
import { SkillRow } from "./SkillRow";
import { useSkills } from "./useSkills";

/** The imported skills, by category, and importing one more. */
export function SkillsTab({
  search,
  activeCat,
  setActiveCat,
  onError,
}: {
  search: string;
  activeCat: string;
  setActiveCat: (c: string) => void;
  onError: (e: string | null) => void;
}) {
  const { list, loading, refresh, isEnabled, toggle, togglePinned } =
    useSkills(onError);
  const [reviewFolder, setReviewFolder] = useState<string | null>(null);
  const importing = reviewFolder != null;
  const [viewing, setViewing] = useState<ClaudeSkillRow | null>(null);

  const onView = useCallback(
    async (s: ClaudeSkillSummary) => {
      try {
        const full = await api.claudeSkillGet(s.name);
        if (!full) {
          onError(`Skill "${s.name}" no longer exists.`);
          return;
        }
        setViewing(full);
      } catch (e) {
        onError(`Inspect failed: ${e}`);
      }
    },
    [onError],
  );

  // Import — reuse the directory picker + claude_skill_import flow.
  const onImport = useCallback(async () => {
    if (importing) return;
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
      onError(
        `Folder picker failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }
    if (!folder) return;
    onError(null);
    // Every import is reviewed (and a replace diffed) before it is written.
    setReviewFolder(folder);
  }, [importing, onError]);

  // Category counts over the FULL list (chips show totals, not the filtered
  // subset — matching the Hermes "All 24 / Apple 5 …" pattern).
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of list) m.set(s.category, (m.get(s.category) ?? 0) + 1);
    return [...m.entries()]
      .map(([cat, n]) => ({ cat, n }))
      .sort((a, b) => a.cat.localeCompare(b.cat));
  }, [list]);

  // Filter by chip + search, then group by category, pinned-first within group.
  const grouped = useMemo(() => {
    const filtered = list.filter(
      (s) =>
        (activeCat === ALL || s.category === activeCat) &&
        matches(search, s.name, s.description, s.category),
    );
    const byCat = new Map<string, ClaudeSkillSummary[]>();
    for (const s of filtered) {
      const arr = byCat.get(s.category) ?? [];
      arr.push(s);
      byCat.set(s.category, arr);
    }
    return [...byCat.entries()]
      .map(([cat, rows]) => ({
        cat,
        rows: rows.sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          return a.name.localeCompare(b.name);
        }),
      }))
      .sort((a, b) => a.cat.localeCompare(b.cat));
  }, [list, activeCat, search]);

  return (
    <>
      <div className="st-toolbar">
        <button
          type="button"
          className="st-browse-btn"
          onClick={() => void onImport()}
          disabled={importing}
          data-testid="st-skills-import"
        >
          <Puzzle size={15} aria-hidden="true" />
          {importing ? "Importing…" : "Import skill"}
        </button>
      </div>
      {reviewFolder && (
        <SkillImportReview
          folder={reviewFolder}
          onDone={(row) => {
            setReviewFolder(null);
            announce(`Imported skill ${row.name}`);
            void refresh();
          }}
          onCancel={() => setReviewFolder(null)}
        />
      )}

      <CategoryChips
        counts={counts}
        active={activeCat}
        onPick={setActiveCat}
        total={list.length}
      />

      <div className="st-body" data-testid="st-skills-body">
        {list.length === 0 && !loading ? (
          <EmptyState
            icon={<Puzzle size={24} />}
            heading="No skills imported"
            sub="Import a folder containing a SKILL.md file. You review it first; it starts turned off. Enabled skills are offered to agents in chat, and to flow cards that list the skill tools."
          />
        ) : grouped.length === 0 ? (
          <div className="st-empty">No skills match your search.</div>
        ) : (
          grouped.map(({ cat, rows }) => (
            <section className="st-section" key={cat}>
              <div className="st-section-head">{cat}</div>
              {rows.map((s) => (
                <SkillRow
                  key={s.id}
                  skill={s}
                  on={isEnabled(s)}
                  onView={() => void onView(s)}
                  onTogglePinned={() => void togglePinned(s)}
                  onToggle={() => void toggle(s)}
                />
              ))}
            </section>
          ))
        )}
      </div>

      {viewing && (
        <SkillBodyViewer skill={viewing} onClose={() => setViewing(null)} />
      )}
    </>
  );
}
