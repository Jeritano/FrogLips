import { NodeModelSelect } from "../NodeModelSelect";
import { RouteEditor } from "../RouteEditor";
import type { NodeFieldsProps } from "./fields";

/** The routes to choose from, and the model that chooses. */
export function RouterFields({ config, models, presets, patch }: NodeFieldsProps) {
  return (
    <>
      <RouteEditor
        routes={config.routes ?? []}
        models={models}
        presets={presets}
        onChange={(routes) => patch({ routes })}
      />
      <NodeModelSelect
        label="Classifier model (optional)"
        models={models}
        model={config.routerModel ?? null}
        backend={config.routerBackend ?? null}
        onChange={(m, b) => patch({ routerModel: m, routerBackend: b })}
      />
    </>
  );
}
