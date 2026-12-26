/* Allowlist values: undefined/null = no restriction, [] = nothing allowed.
 * Import-free so UI code can use it without loading the agent loop. */

/** List entry for the tools of every MCP server, now and later. They cannot be
 *  listed by name where a server may not have started yet. */
export const ALL_MCP_TOOLS = "mcp__*";

/** True when `list` names `tool`, or names all MCP tools and it is one. */
export function listAllows(list: ReadonlySet<string>, tool: string): boolean {
  return (
    list.has(tool) || (tool.startsWith("mcp__") && list.has(ALL_MCP_TOOLS))
  );
}

/**
 * Tools both lists permit. Two disjoint lists give an empty list, meaning
 * nothing is allowed.
 */
export function intersectAllowlists(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): string[] | undefined {
  if (a == null) return b == null ? undefined : [...b];
  if (b == null) return [...a];
  const inA = new Set(a);
  const inB = new Set(b);
  return [
    ...b.filter((t) => listAllows(inA, t)),
    ...a.filter((t) => !inB.has(t) && listAllows(inB, t)),
  ];
}

/**
 * Convert a picker or preset selection to an allowlist. In those two places an
 * empty selection means "all tools", so it becomes `undefined` here and the
 * empty list keeps its one meaning inside the agent loop.
 */
export function allowlistFromSelection(
  selection: readonly string[] | null | undefined,
): string[] | undefined {
  return selection && selection.length > 0 ? [...selection] : undefined;
}
