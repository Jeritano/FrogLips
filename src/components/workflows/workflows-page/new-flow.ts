import { api } from "../../../lib/tauri-api";
import type { FlowImport } from "../../../lib/workflow/export";
import {
  serializeWorkflowGraph,
  type Workflow,
  type WorkflowGraph,
} from "../../../types";

/** Store a new flow, and return it ready to open. */
export async function saveNewFlow(
  name: string,
  graph: WorkflowGraph,
): Promise<Workflow> {
  const id = await api.workflowSave(null, name, serializeWorkflowGraph(graph));
  const now = Date.now();
  return { id, name, graph, created_at: now, updated_at: now };
}

/** What the user is told after an import, above all what was left out. */
export function importNotice(
  imported: Extract<FlowImport, { ok: true }>,
): string {
  const schedules = imported.removedSchedules
    .map((r) => `${r.card} (${r.schedule})`)
    .join(", ");
  const hidden = imported.removedHidden
    .map((r) => `${r.card} (${r.count})`)
    .join(", ");
  return `Imported. Open each card and Arm it before the Flow can run.${
    schedules ? ` Schedules were not imported: ${schedules}.` : ""
  }${
    hidden
      ? ` Hidden characters were removed from the text of: ${hidden}. Someone may have meant to slip instructions past you; read these cards closely.`
      : ""
  }`;
}
