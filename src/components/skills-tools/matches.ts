/** Whether one of the fields holds the search text; an empty one always does. */
export function matches(search: string, ...fields: string[]): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  return fields.some((f) => f.toLowerCase().includes(q));
}
