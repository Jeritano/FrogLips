/* ── Shareable Flows ─────────────────────────────────────────────────────────
 *
 * A portable, versioned document for exporting/importing a Flow as text (copy
 * to clipboard → paste anywhere → import on another machine). An imported Flow
 * goes through the same limits as a saved one, gets card ids of its own, and
 * arrives with nothing switched on. Characters a reader cannot see are removed
 * from the text its cards give a model, and the import says how many. A verify
 * command that is not one line of visible text arrives as it is, but cannot be
 * armed or run until it is edited. The Rust `validate_graph_json` (size cap +
 * shape) checks it again on save.
 */

import {
  parseWorkflow,
  type WorkflowCard,
  type WorkflowGraph,
} from "../../types";
import { validateGraph } from "./graph";
import { hiddenCharsInCard, withVisibleText } from "./card-text";

/** Bump when the doc shape changes incompatibly. */
export const FLOW_SCHEMA_VERSION = 1;
const MAGIC = "froglips_flow";

export interface FlowDoc {
  froglips_flow: number; // schema version
  name: string;
  graph: WorkflowGraph;
}

/** Approvals belong to this Mac, and the approved folder is a local path. */
function withoutApprovals(card: WorkflowCard): WorkflowCard {
  const { armedWorkspace: _folder, egressAck: _web, ...rest } = card;
  return rest;
}

/** Serialize a Flow to a portable, pretty-printed document string. */
export function flowToDoc(name: string, graph: WorkflowGraph): string {
  const doc: FlowDoc = {
    froglips_flow: FLOW_SCHEMA_VERSION,
    name: name.trim() || "Imported Flow",
    graph: { ...graph, cards: graph.cards.map(withoutApprovals) },
  };
  return JSON.stringify(doc, null, 2);
}

export type FlowImport =
  | {
      ok: true;
      name: string;
      graph: WorkflowGraph;
      /** Schedules the document carried. They are never imported. */
      removedSchedules: { card: string; schedule: string }[];
      /** Cards whose text held hidden characters, and how many were removed. */
      removedHidden: { card: string; count: number }[];
    }
  | { ok: false; error: string };

/** An imported card waits for review with every approval reset, and its
 *  model-facing text holds only what the card shows. */
function inertImport(card: WorkflowCard, id: string): WorkflowCard {
  return {
    ...withoutApprovals(withVisibleText(card)),
    id,
    origin: "imported",
    needsReview: true,
    unattended: false,
    schedule: null,
  };
}

/** Parse + validate a pasted/loaded Flow document. Never throws. */
export function flowFromDoc(text: string): FlowImport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: "Not valid JSON — paste the whole exported Flow.",
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "Not a Flow document." };
  }
  const d = parsed as Record<string, unknown>;
  if (typeof d[MAGIC] !== "number") {
    return { ok: false, error: "Not a Froglips Flow export." };
  }
  if (d[MAGIC] !== FLOW_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Unsupported Flow version ${String(d[MAGIC])} (this build reads v${FLOW_SCHEMA_VERSION}).`,
    };
  }
  const g = d.graph as Partial<WorkflowGraph> | undefined;
  if (!g || !Array.isArray(g.cards) || !Array.isArray(g.edges)) {
    return {
      ok: false,
      error: "Flow document is missing its cards/edges graph.",
    };
  }
  const loaded = parseWorkflow({
    id: 0,
    name: "",
    graph_json: JSON.stringify(g),
    created_at: 0,
    updated_at: 0,
  }).graph;
  if (
    loaded.cards.length !== g.cards.length ||
    loaded.edges.length !== g.edges.length
  ) {
    return {
      ok: false,
      error:
        "Invalid Flow graph: some cards or connections are malformed or duplicated.",
    };
  }
  const v = validateGraph(loaded);
  if (!v.ok) {
    return { ok: false, error: `Invalid Flow graph: ${v.error}` };
  }
  // Fresh ids: an imported card must never be mistaken for one the user, or a
  // bundled template, already has.
  const newId = new Map(
    loaded.cards.map((c) => [c.id, `card-${crypto.randomUUID()}`]),
  );
  const idFor = (old: string) => newId.get(old) as string;
  const graph: WorkflowGraph = {
    cards: loaded.cards.map((c) => inertImport(c, idFor(c.id))),
    edges: loaded.edges.map((e) => ({ from: idFor(e.from), to: idFor(e.to) })),
  };
  const name =
    typeof d.name === "string" && d.name.trim()
      ? d.name.trim()
      : "Imported Flow";
  return {
    ok: true,
    name,
    graph,
    removedSchedules: loaded.cards.flatMap((c) =>
      c.schedule ? [{ card: withVisibleText(c).name, schedule: c.schedule }] : [],
    ),
    removedHidden: loaded.cards.flatMap((c) => {
      const count = hiddenCharsInCard(c);
      return count > 0 ? [{ card: withVisibleText(c).name, count }] : [];
    }),
  };
}
