/* Allowlist values: undefined/null = no restriction, [] = nothing allowed.
 * Import-free so UI code can use it without loading the agent loop. */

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
  return b.filter((t) => inA.has(t));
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
