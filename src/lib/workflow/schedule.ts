/** Payload of the `workflow-trigger` Tauri event emitted by the scheduler. */
export interface WorkflowTriggerPayload {
  workflow_id: number;
  card_id: string;
  /** Unix seconds. The scheduler sends a trigger again until it is taken. */
  fired_at: number;
}

/** Narrow an arbitrary event payload to a `WorkflowTriggerPayload`. */
export function parseWorkflowTrigger(
  payload: unknown,
): WorkflowTriggerPayload | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  // `typeof number` is true for NaN, ±Infinity, floats, and negatives — none
  // of which are valid SQLite rowids. Require a positive integer and reject
  // anything else. Same idea on card_id: an empty string passes the type
  // check but produces a misleading "Start card "" is not in the workflow
  // graph." error downstream.
  if (
    typeof p.workflow_id !== "number" ||
    !Number.isInteger(p.workflow_id) ||
    p.workflow_id <= 0
  ) {
    return null;
  }
  if (typeof p.card_id !== "string" || p.card_id.length === 0) {
    return null;
  }
  if (typeof p.fired_at !== "number" || !Number.isInteger(p.fired_at)) {
    return null;
  }
  return {
    workflow_id: p.workflow_id,
    card_id: p.card_id,
    fired_at: p.fired_at,
  };
}
