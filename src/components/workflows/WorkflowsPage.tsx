import { useEffect, useState } from "react";
import { api } from "../../lib/tauri-api";
import { announce } from "../../lib/announce";
import { useTwoClickConfirm } from "../../lib/use-two-click-confirm";
import { useWorkspaceStatus } from "../../hooks/useWorkspaceRoot";
import { useWorkflowRunControl } from "../../lib/workflow/run-context";
import { flowToDoc } from "../../lib/workflow/export";
import {
  cloneTemplateGraph,
  type FlowTemplate,
} from "../../lib/workflow/templates";
import type { ServerStatus, Workflow } from "../../types";
import { CardForm } from "./CardForm";
import { PreRunDialog, type PreRunCheck } from "./PreRunDialog";
import { SkillsPanel } from "./SkillsPanel";
import { FlowEditorHeader } from "./workflows-page/FlowEditorHeader";
import { FlowPicker } from "./workflows-page/FlowPicker";
import { saveNewFlow } from "./workflows-page/new-flow";
import { RunHistoryPanel } from "./workflows-page/RunHistoryPanel";
import { RunSurface } from "./workflows-page/RunSurface";
import { useCardForm } from "./workflows-page/useCardForm";
import { useCardTest } from "./workflows-page/useCardTest";
import { useChainCheck } from "./workflows-page/useChainCheck";
import { useFlowList } from "./workflows-page/useFlowList";
import { useOpenFlow } from "./workflows-page/useOpenFlow";
import { useStartRun } from "./workflows-page/useStartRun";

interface Props {
  /** Current backend status — supplies the model the runner needs. */
  status: ServerStatus | null;
}

/**
 * The Flows page: the list of flows, or the one that is open.
 *
 * A run belongs to the App-level WorkflowRunProvider, so leaving this page does
 * not stop it. The page reads only the provider's stable control surface; what
 * changes with every streamed token is read in `<RunSurface>` alone.
 *
 * A flow that starts on its schedule is handled at App scope by
 * `ScheduledWorkflowRunner` (src/lib/workflow/use-scheduled-run.ts), because
 * this page is not mounted while another view is open.
 */
export function WorkflowsPage({ status }: Props) {
  const run = useWorkflowRunControl();
  const running = run.runningWorkflowId !== null;
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const deleteConfirm = useTwoClickConfirm();

  // Errors of a finished run show in the page's own banner.
  useEffect(() => {
    if (run.lastSummary?.errorBanner) {
      setErr(run.lastSummary.errorBanner);
    }
  }, [run.lastSummary]);

  // The folder the file-writing cards work in, shown to the user. `undefined`
  // = not yet loaded (render nothing).
  const workspace = useWorkspaceStatus();
  const { list, refreshList, noteSaved } = useFlowList();
  const flow = useOpenFlow({ onSaved: noteSaved, onSaveError: setErr });
  const { selected, name, cards, edges, setCards, setEdges } = flow;
  const chain = useChainCheck(cards, edges);
  const form = useCardForm({ cards, edges, setCards, setEdges });

  /** Questions a run or a test still needs answered before it starts. */
  const [preRun, setPreRun] = useState<PreRunCheck | null>(null);
  const start = useStartRun({
    flow,
    chainOk: chain.ok,
    status,
    ask: setPreRun,
    setErr,
  });
  const testCard = useCardTest({ cards, edges, status, ask: setPreRun });

  function openWorkflow(w: Workflow) {
    setNotice(null);
    flow.open(w);
    // The message of an earlier run must not carry over to another flow. The
    // flow that is running keeps its live state.
    if (run.runningWorkflowId !== w.id) {
      run.clearSummary();
    }
    // Nothing of the flow open before stays: its card form would point at a
    // card this flow does not have.
    form.close();
    setSkillsOpen(false);
    setHistoryOpen(false);
    setErr(null);
  }

  async function createWorkflow() {
    try {
      const wf = await saveNewFlow("Untitled workflow", {
        cards: [],
        edges: [],
      });
      await refreshList();
      openWorkflow(wf);
    } catch (e) {
      setErr(`Failed to create workflow: ${e}`);
    }
  }

  async function useTemplate(t: FlowTemplate) {
    try {
      const wf = await saveNewFlow(t.name, cloneTemplateGraph(t));
      await refreshList();
      openWorkflow(wf);
    } catch (e) {
      setErr(`Failed to use template "${t.name}": ${e}`);
    }
  }

  async function openImported(wf: Workflow, importNotice: string) {
    await refreshList();
    openWorkflow(wf);
    setNotice(importNotice);
  }

  async function deleteWorkflow(id: number) {
    try {
      await api.workflowDelete(id);
      await refreshList();
    } catch (e) {
      setErr(`Failed to delete workflow: ${e}`);
    }
  }

  // Copies the open Flow as a portable doc, to paste anywhere.
  async function exportFlow() {
    try {
      await api.agentClipboardSet(flowToDoc(name, { cards, edges }));
      announce("Flow copied to clipboard");
    } catch (e) {
      setErr(`Failed to copy Flow: ${e}`);
    }
  }

  function stopRun() {
    run.stop();
    announce("Workflow run stopped");
  }

  if (!selected) {
    return (
      <FlowPicker
        list={list}
        err={err}
        onDismissErr={() => setErr(null)}
        deleteConfirm={deleteConfirm}
        onOpen={openWorkflow}
        onDelete={(id) => void deleteWorkflow(id)}
        onCreate={() => void createWorkflow()}
        onUseTemplate={(t) => void useTemplate(t)}
        onImported={(wf, note) => void openImported(wf, note)}
      />
    );
  }

  return (
    <div className="wf-page wf-editor" data-testid="workflows-page">
      <FlowEditorHeader
        name={name}
        onNameChange={flow.setName}
        warning={chain.warning}
        running={running}
        canRun={chain.canRun}
        onBack={flow.close}
        onExport={() => void exportFlow()}
        onOpenHistory={() => setHistoryOpen(true)}
        onOpenSkills={() => setSkillsOpen(true)}
        onRun={start.runAll}
        onStop={stopRun}
      />
      {err && (
        <div className="wf-error" role="alert" onClick={() => setErr(null)}>
          {err}
        </div>
      )}
      {notice && (
        <div
          className="wf-warning"
          data-testid="wf-notice"
          onClick={() => setNotice(null)}
        >
          {notice}
        </div>
      )}
      <div className="wf-editor-body">
        <RunSurface
          cards={cards}
          edges={edges}
          onCardsChange={setCards}
          onEdgesChange={setEdges}
          onConfigure={form.editCard}
          onRunCard={start.runCard}
          onDeleteCard={form.deleteCard}
          onCreateFromDeck={form.createFromDeck}
          onRerunFromCard={start.runFromCard}
          onStopCard={run.stopCard}
          workspace={workspace}
        />
      </div>
      {form.card && (
        <CardForm
          card={form.card}
          upstream={form.upstream}
          workspace={workspace}
          origin={form.origin}
          isNew={form.isNew}
          onSave={form.save}
          onClose={form.close}
          onTest={testCard}
        />
      )}
      {preRun && (
        <PreRunDialog
          check={preRun}
          onCancel={() => {
            setPreRun(null);
            preRun.cancel?.();
          }}
          onApprove={preRun.approve}
        />
      )}
      <SkillsPanel
        workflowId={selected.id}
        workflowName={name || selected.name}
        open={skillsOpen}
        onClose={() => setSkillsOpen(false)}
      />
      <RunHistoryPanel
        workflowId={selected.id}
        workflowName={name || selected.name}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        // Refetch whenever a run of THIS workflow finishes while the panel is
        // open (the provider stamps `finishedAt` on completion), so the newest
        // run appears without the user reopening the panel.
        refetchKey={
          run.lastSummary?.workflowId === selected.id
            ? (run.lastSummary?.finishedAt ?? 0)
            : 0
        }
      />
    </div>
  );
}
