import { useCallback, useEffect, useRef } from "react";

import { useTauriEvent } from "../../hooks/useTauriEvent";
import { useEvent } from "../../hooks/useEvent";
import { api } from "../tauri-api";
import { logDiag } from "../diagnostics";
import { parseWorkflow, type ServerStatus, type WorkflowCard } from "../../types";
import { preloadCardModels } from "./model-preload";
import { assertMayStart, cardsForRun } from "./review";
import { parseWorkflowTrigger, type WorkflowTriggerPayload } from "./schedule";
import { reportScheduledRefusal } from "./schedule-notify";
import { useWorkflowRunControl } from "./run-context";
import type { RunWorkflowOptions } from "./runner";

/**
 * App-level glue for the Rust scheduler's `workflow-trigger` event.
 *
 * WHY THIS LIVES AT APP SCOPE, NOT IN WorkflowsPage:
 * the Flows page (`WorkflowsPage`) is lazy-mounted and is rendered only while
 * the Flows view is open (`{view === "workflows" ? <WorkflowsPage/> : …}` in
 * App.tsx). If the `workflow-trigger` listener lived there, navigating to Chat
 * or Table would unmount it — the Rust scheduler would still emit (and mark the
 * card fired), so a flow scheduled to run while you were on another view was
 * silently dropped until its next occurrence. Mounting the listener here, below
 * the always-on `WorkflowRunProvider`, means a due flow fires regardless of
 * which view is open.
 *
 * HARD LIMIT (not fixed here, by design): the agent loop runs in this webview.
 * If the app is fully quit, its window closed (no tray-hide today), or the Mac
 * is asleep, nothing runs — there is no headless/background runner. Scheduling
 * is "fire due flows while Froglips is open and awake", NOT cron-style
 * unattended execution. The schedule editor says so (see CardForm).
 *
 * Runs go through the app-level `WorkflowRunProvider` (`run.start`), so the
 * canvas/RunSurface still paint live when the triggered flow happens to be open,
 * and the completion notification applies. One run goes at a time: a flow that
 * comes due during another run starts when that one has ended.
 */
export function useScheduledWorkflowTrigger(status: ServerStatus | null): void {
  const run = useWorkflowRunControl();
  const statusRef = useRef(status);
  statusRef.current = status;
  // Flows that came due while another run was going; each starts after it.
  const waiting = useRef<WorkflowTriggerPayload[]>([]);
  const starting = useRef(false);

  const startNext = useEvent(async (): Promise<void> => {
    if (starting.current || run.runningWorkflowId !== null) return;
    const trigger = waiting.current.shift();
    if (!trigger) return;
    starting.current = true;
    let started = false;
    try {
      started = await startTriggered(trigger);
    } catch (err) {
      logDiag({
        level: "warn",
        source: "workflow-schedule",
        message: "workflow-trigger handling failed",
        detail: err,
      });
    } finally {
      starting.current = false;
    }
    if (!started) void startNext();
  });

  /** False when this flow cannot run and the next one may go. */
  const startTriggered = useEvent(
    async (trigger: WorkflowTriggerPayload): Promise<boolean> => {
      // Always derive from the persisted graph, never from any open editor
      // buffer (the triggered flow may not be the one on screen).
      const raw = await api.workflowGet(trigger.workflow_id);
      if (!raw) return false;
      const wf = parseWorkflow(raw);
      // The runner and the run context check all of this again. Doing it here
      // keeps a flow that cannot run from replacing the last run on screen.
      let reachable: WorkflowCard[];
      try {
        reachable = cardsForRun(wf.graph, { startCardId: trigger.card_id });
        await assertMayStart(reachable, { scheduled: true });
      } catch (err) {
        reportScheduledRefusal(
          wf.id,
          wf.name,
          err instanceof Error ? err.message : String(err),
        );
        return false;
      }

      // Model-coverage gate: a card without its own model needs a loaded
      // default to fall back on. No default + missing model → skip rather
      // than start a run that will immediately fail.
      const now = statusRef.current;
      const missing = reachable.filter((c) => !c.model);
      const fallbackModel = now?.model ?? "";
      if (missing.length > 0 && !fallbackModel) {
        reportScheduledRefusal(
          wf.id,
          wf.name,
          `${missing.length} card(s) have no model and none is loaded.`,
        );
        return false;
      }

      const opts: Omit<RunWorkflowOptions, "signal" | "workflowId"> = {
        model: fallbackModel,
        defaultBackend:
          (now?.backend as RunWorkflowOptions["defaultBackend"]) ?? undefined,
        serverStatus: now,
        scheduled: true,
        startCardId: trigger.card_id,
      };

      const accepted = run.start({
        workflowId: wf.id,
        graph: wf.graph,
        workflowName: wf.name,
        opts,
        preflight: (signal) =>
          preloadCardModels(reachable, {
            getStatus: () => statusRef.current,
            signal,
          }),
      });
      // Another run got in first; this one waits for it to end.
      if (!accepted) waiting.current.unshift(trigger);
      return true;
    },
  );

  useTauriEvent<unknown>(
    "workflow-trigger",
    useCallback(
      (e) => {
        const trigger = parseWorkflowTrigger(e.payload);
        if (!trigger) return;
        const known = waiting.current.some(
          (t) =>
            t.workflow_id === trigger.workflow_id &&
            t.card_id === trigger.card_id,
        );
        if (!known) waiting.current.push(trigger);
        void startNext();
      },
      [startNext],
    ),
  );

  useEffect(() => {
    if (run.runningWorkflowId === null) void startNext();
  }, [run.runningWorkflowId, startNext]);
}

/**
 * Tiny always-mounted host for {@link useScheduledWorkflowTrigger}. Rendered
 * once in App's tree (below `WorkflowRunProvider`) so the run-control
 * subscription stays out of the heavy `<App>` body. Renders nothing.
 */
export function ScheduledWorkflowRunner({
  status,
}: {
  status: ServerStatus | null;
}): null {
  useScheduledWorkflowTrigger(status);
  return null;
}
