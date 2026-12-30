import type { WorkflowNodeConfig, WorkflowNodeType } from "../../../types";
import { BlackboardFields } from "./node-config/BlackboardFields";
import { BudgetFields } from "./node-config/BudgetFields";
import { CascadeFields } from "./node-config/CascadeFields";
import { CriticFields } from "./node-config/CriticFields";
import type { NodeFieldsProps } from "./node-config/fields";
import { ParallelFields } from "./node-config/ParallelFields";
import { RouterFields } from "./node-config/RouterFields";
import { SamplingFields } from "./node-config/SamplingFields";

const FIELDS: Partial<
  Record<WorkflowNodeType, (props: NodeFieldsProps) => React.ReactNode>
> = {
  moa: SamplingFields,
  consistency: SamplingFields,
  critic: CriticFields,
  cascade: CascadeFields,
  router: RouterFields,
  blackboard: BlackboardFields,
  budget: BudgetFields,
  parallel: ParallelFields,
};

/**
 * The settings of a card that is not a plain agent: the fields of its node
 * type. Numbers are clamped to the same bounds the loader
 * (`normalizeNodeConfig`) enforces so the live value matches what persists.
 */
export function NodeConfigEditor({
  onChange,
  ...node
}: Omit<NodeFieldsProps, "patch"> & {
  onChange: (cfg: WorkflowNodeConfig) => void;
}) {
  const Fields = FIELDS[node.nodeType];
  return (
    <div
      className="wf-field"
      style={{
        border: "1px solid var(--border-subtle)",
        borderRadius: 8,
        padding: 10,
        display: "grid",
        gap: 10,
      }}
    >
      <span style={{ fontWeight: 600 }}>Orchestration settings</span>
      {Fields && (
        <Fields
          {...node}
          patch={(p) => onChange({ ...node.config, ...p })}
        />
      )}
    </div>
  );
}
