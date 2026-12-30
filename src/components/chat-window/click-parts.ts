import { lazyPart } from "../../lib/lazy-part";

// The panels and windows of the chat that only a click opens. They are not
// needed to draw it, so they come in chunks of their own right after it.

export const AgentSettingsPanel = lazyPart(() =>
  import("../AgentSettingsPanel").then((m) => m.AgentSettingsPanel),
);
export const CitationConfirmDialog = lazyPart(() =>
  import("../CitationConfirmDialog").then((m) => m.CitationConfirmDialog),
);
export const ParamsPanel = lazyPart(() =>
  import("../ParamsPanel").then((m) => m.ParamsPanel),
);
export const RoutesSettings = lazyPart(() =>
  import("../RoutesSettings").then((m) => m.RoutesSettings),
);
export const ToolHistory = lazyPart(() =>
  import("../ToolHistory").then((m) => m.ToolHistory),
);

/** Fetches them all, so each opens at once. */
export function preloadClickParts() {
  for (const part of [
    AgentSettingsPanel,
    CitationConfirmDialog,
    ParamsPanel,
    RoutesSettings,
    ToolHistory,
  ])
    void part.preload();
}
