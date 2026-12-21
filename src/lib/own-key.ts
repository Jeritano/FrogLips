/* Lookups in fixed tables by a name that came from outside (a model, a skill,
 * a Flow). Only the table's own entries answer: inherited members such as
 * `constructor`, `toString` or `__proto__` are never mistaken for one. */

/** True when `key` is one of `table`'s own entries. */
export function hasOwnKey(table: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

/** `table[key]` when `key` is one of the table's own entries, else undefined. */
export function ownValue<T>(
  table: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return hasOwnKey(table, key) ? table[key] : undefined;
}
