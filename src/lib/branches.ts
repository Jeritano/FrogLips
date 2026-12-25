/**
 * The chat at the top of `id`'s branches, following parents that still exist.
 */
export function topOfBranches(
  id: number,
  conversations: ReadonlyArray<{ id: number; parent_conv_id?: number | null }>,
): number {
  const byId = new Map(conversations.map((c) => [c.id, c]));
  const seen = new Set<number>();
  let top = id;
  while (!seen.has(top)) {
    seen.add(top);
    const parent = byId.get(top)?.parent_conv_id;
    if (parent == null || !byId.has(parent) || seen.has(parent)) break;
    top = parent;
  }
  return top;
}
