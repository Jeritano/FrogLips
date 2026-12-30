import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../../lib/tauri-api";
import { logDiag } from "../../../lib/diagnostics";
import {
  parseWorkflow,
  serializeWorkflowGraph,
  type Workflow,
  type WorkflowGraph,
} from "../../../types";
import {
  FLOW_TEMPLATES,
  cloneTemplateGraph,
} from "../../../lib/workflow/templates";
import { healStaleTemplateClones } from "../../../lib/workflow/heal-templates";

/** The saved flows, plus the upkeep done once when the page opens. */
export function useFlowList() {
  const [list, setList] = useState<Workflow[]>([]);

  const refreshList = useCallback(async () => {
    try {
      setList((await api.workflowList()).map(parseWorkflow));
    } catch (e) {
      logDiag({
        level: "warn",
        source: "workflows",
        message: "workflowList failed",
        detail: e,
      });
    }
  }, []);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  useDemoFlow(refreshList);
  useSavedFlowUpkeep(refreshList);

  /** Show what was just saved without reading the list again. */
  const noteSaved = useCallback(
    (id: number, name: string, graph: WorkflowGraph) =>
      setList((l) => l.map((w) => (w.id === id ? { ...w, name, graph } : w))),
    [],
  );

  return { list, refreshList, noteSaved };
}

/**
 * Gives a new user one ready-to-run flow that shows what a finished
 * multi-agent run looks like. Done once (flag in localStorage), and only when
 * the list is empty, so nothing is added to a workspace in use.
 */
function useDemoFlow(refreshList: () => Promise<void>) {
  const demoSeeded = useRef(false);
  useEffect(() => {
    if (demoSeeded.current) return;
    if (localStorage.getItem("froglips.demoFlowSeeded")) return;
    // Claimed before the first await: StrictMode runs this effect twice, and
    // both would otherwise add a demo flow.
    demoSeeded.current = true;
    void (async () => {
      try {
        const existing = await api.workflowList();
        if (existing.length > 0) {
          localStorage.setItem("froglips.demoFlowSeeded", "1");
          return;
        }
        const t =
          FLOW_TEMPLATES.find((x) => x.id === "brainstorm-moa") ??
          FLOW_TEMPLATES[0];
        if (!t) return;
        const graph = cloneTemplateGraph(t);
        await api.workflowSave(
          null,
          `Demo — ${t.name} (try me)`,
          serializeWorkflowGraph(graph),
        );
        localStorage.setItem("froglips.demoFlowSeeded", "1");
        await refreshList();
      } catch (e) {
        logDiag({
          level: "info",
          source: "workflows",
          message: "demo flow seed skipped",
          detail: e,
        });
      }
    })();
  }, [refreshList]);
}

/**
 * Brings saved flows up to date once per load: the few template mistakes that
 * live on in copies (see heal-templates.ts). It never turns on auto-approve
 * or adds a tool. Idempotent, so it is safe to run on every mount.
 */
function useSavedFlowUpkeep(refreshList: () => Promise<void>) {
  const healed = useRef(false);
  useEffect(() => {
    if (healed.current) return;
    healed.current = true;
    void (async () => {
      try {
        const loaded = (await api.workflowList()).map(parseWorkflow);
        const results = healStaleTemplateClones(loaded);
        const changed = results.filter((r) => r.changed);
        if (changed.length === 0) return;
        for (const { workflow } of changed) {
          await api.workflowSave(
            workflow.id,
            workflow.name,
            serializeWorkflowGraph(workflow.graph),
          );
        }
        logDiag({
          level: "info",
          source: "workflows",
          message: `brought ${changed.length} saved flow(s) up to date`,
        });
        await refreshList();
      } catch (e) {
        logDiag({
          level: "warn",
          source: "workflows",
          message: "template-clone heal skipped",
          detail: e,
        });
      }
    })();
  }, [refreshList]);
}
