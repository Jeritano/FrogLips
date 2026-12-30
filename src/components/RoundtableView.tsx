import { useState } from "react";
import { useRoundtableRun } from "../lib/roundtable/run-context";
import { useTwoClickConfirm } from "../lib/use-two-click-confirm";
import { clearSaveState } from "./roundtable/outcomes";
import { OutcomesList, outcomeRows } from "./roundtable/OutcomesList";
import { OutcomeView } from "./roundtable/OutcomeView";
import { RunView } from "./roundtable/RunView";
import { MIN_SEATS } from "./roundtable/seats";
import {
  defaultSettings,
  sameSettings,
  settingsFromPreset,
  type TableSettings,
} from "./roundtable/table-settings";
import { TableEditor } from "./roundtable/TableEditor";
import { TablesList } from "./roundtable/TablesList";
import { useTopbarSlot } from "./roundtable/Topbar";
import { useModelOptions } from "./roundtable/useModelOptions";
import { useOutcomes, type OpenOutcome } from "./roundtable/useOutcomes";
import { useSavedTables } from "./roundtable/useSavedTables";
import { useSaveToFile } from "./roundtable/useSaveToFile";
import { useStartRun } from "./roundtable/useStartRun";
import { useTableSettings } from "./roundtable/useTableSettings";

/**
 * The Table page: several models discuss a topic in turns. The run itself
 * belongs to RoundtableRunProvider, so it goes on while another page is open;
 * this page shows it, and otherwise the saved tables, the editor or the stored
 * outcomes.
 */
export function RoundtableView() {
  const run = useRoundtableRun();
  const topbarSlot = useTopbarSlot();
  const draft = useTableSettings();
  const { settings } = draft;
  const tables = useSavedTables(draft);
  const { fileMsg, setFileMsg, saveToFile } = useSaveToFile();
  const outcomes = useOutcomes(tables.loadedId, tables.editing, setFileMsg);
  const models = useModelOptions();
  const setup = useStartRun(settings, models.optionByKey, (config, prices) => {
    const started = run.start(config, prices, (done) =>
      outcomes.store(tables.loadedId, settings, done),
    );
    if (started) clearSaveState();
    return started;
  });
  const [injectText, setInjectText] = useState("");
  // Reset and the delete buttons take two clicks.
  const confirmer = useTwoClickConfirm();
  const resetArmed = confirmer.armed === "reset";

  const createTable = (name: string, s: TableSettings) => {
    tables.create(name, s);
    setup.reset();
  };
  const openTable = (id: string) => {
    tables.open(id);
    setup.reset();
  };

  // Settings that differ from what is in the editor open as a new table, so the
  // open one is not overwritten.
  const runAgain = ({ meta, payload: { editor } }: OpenOutcome) => {
    if (tables.loadedId !== null && sameSettings(editor, settings)) {
      tables.setEditing(true);
    } else {
      tables.create(`${meta.name.slice(0, 60)} (again)`, {
        seats:
          editor.seats.length >= MIN_SEATS
            ? editor.seats.map((s) => ({ ...s }))
            : defaultSettings().seats,
        topic: editor.topic,
        memoryMode: editor.memoryMode,
        maxRounds: editor.maxRounds,
        maxUsd: editor.maxUsd,
      });
    }
    outcomes.close(false);
  };

  // Clears a finished run and restores the default settings of the open table,
  // which keeps its name and outcomes. A running table has to be stopped first.
  const resetAll = () => {
    if (run.running) return;
    run.clear();
    draft.load(defaultSettings());
    setup.reset();
    setInjectText("");
  };
  const requestReset = () => confirmer.request("reset", resetAll);

  // Every view sits in the same outer <div>, which is what scrolls.

  // A running table always shows. A finished one gives way to an outcome or the
  // list of outcomes.
  if (
    run.running ||
    (run.turns.length > 0 && !outcomes.viewing && !outcomes.listOpen)
  ) {
    return (
      <div className="rt-root" data-testid="roundtable-live">
        <RunView
          topbarSlot={topbarSlot}
          injectText={injectText}
          onInjectText={setInjectText}
          fileMsg={fileMsg}
          onSaveToFile={() =>
            void saveToFile(
              run.config?.topic ?? settings.topic,
              run.turns,
              run.totals,
            )
          }
          resetArmed={resetArmed}
          onReset={requestReset}
        />
      </div>
    );
  }

  if (outcomes.viewing) {
    const viewing = outcomes.viewing;
    const { config, turns, totals } = viewing.payload.run;
    return (
      <div className="rt-root" data-testid="roundtable-outcome">
        <OutcomeView
          topbarSlot={topbarSlot}
          outcome={viewing}
          backLabel={tables.editing ? "Outcomes" : "Tables"}
          onBack={() => outcomes.close(tables.editing)}
          onRunAgain={() => runAgain(viewing)}
          fileMsg={fileMsg}
          onSaveToFile={() =>
            void saveToFile(config?.topic ?? viewing.meta.topic, turns, totals)
          }
        />
      </div>
    );
  }

  if (outcomes.listOpen) {
    return (
      <div className="wf-page wf-picker" data-testid="roundtable-outcomes">
        <OutcomesList
          topbarSlot={topbarSlot}
          tableName={tables.name}
          onBack={() => outcomes.setListOpen(false)}
          outcomes={outcomes.outcomes}
          onOpen={outcomes.open}
          onDelete={outcomes.remove}
          confirmer={confirmer}
          fileMsg={fileMsg}
        />
      </div>
    );
  }

  if (!tables.editing) {
    // Saved without a table, or by a table since deleted.
    const looseOutcomes = outcomes.allOutcomes.filter(
      (o) => !tables.savedTables.some((t) => t.id === o.table_id),
    );
    return (
      <div
        className="wf-page wf-picker wf-picker-split"
        data-testid="roundtable-list"
      >
        <TablesList
          topbarSlot={topbarSlot}
          tables={tables.savedTables.map((t) => ({
            key: `t:${t.id}`,
            name: t.name,
            meta: `${t.seats.length} seats`,
            onOpen: () => openTable(t.id),
            onDelete: () => tables.remove(t.id),
          }))}
          looseOutcomes={outcomeRows(
            looseOutcomes,
            outcomes.open,
            outcomes.remove,
          )}
          confirmer={confirmer}
          fileMsg={fileMsg}
          onNew={() => createTable("Untitled roundtable", defaultSettings())}
          onUseTemplate={(p) => createTable(p.label, settingsFromPreset(p))}
        />
      </div>
    );
  }

  return (
    <div className="rt-root" data-testid="roundtable-setup">
      <TableEditor
        topbarSlot={topbarSlot}
        name={tables.name}
        onRename={tables.setName}
        draft={draft}
        models={models}
        onBack={() => tables.setEditing(false)}
        outcomeCount={outcomes.outcomes.length}
        onShowOutcomes={() => outcomes.setListOpen(true)}
        resetArmed={resetArmed}
        onReset={requestReset}
        setupErr={setup.setupErr}
        reloadWarning={setup.reloadWarning}
        onStart={setup.startRun}
      />
    </div>
  );
}
