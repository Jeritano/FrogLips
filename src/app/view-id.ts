/** The pages of the main window. */
export const VIEW_IDS = [
  "chat",
  "workflows",
  "knowledge",
  "mcp",
  "roundtable",
  "messaging",
] as const;

export type ViewId = (typeof VIEW_IDS)[number];
