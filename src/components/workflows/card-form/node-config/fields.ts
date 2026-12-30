import type {
  ModelEntry,
  WorkflowNodeConfig,
  WorkflowNodeType,
} from "../../../../types";

/** A role a card or a route can have. */
export interface RoleChoice {
  id: string;
  name: string;
}

export interface NodeFieldsProps {
  nodeType: WorkflowNodeType;
  config: WorkflowNodeConfig;
  models: ModelEntry[];
  presets: RoleChoice[];
  /** Changes these settings; the others stay as they are. */
  patch: (p: Partial<WorkflowNodeConfig>) => void;
}

/** A typed whole number held between `lo` and `hi`; undefined when the box is
 *  empty or holds no number. */
export function clampInt(
  v: string,
  lo: number,
  hi: number,
): number | undefined {
  if (v === "") return undefined;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : undefined;
}
