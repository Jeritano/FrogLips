/* Built-in tool arguments, brought to the types their schema declares before
 * anything looks at them. The approval window, the heading, the risk and
 * target checks and the handler then all read the same values. */

/** A text argument as every reader takes it: absent is empty. */
export function argText(v: unknown): string {
  if (typeof v === "string") return v;
  return v == null ? "" : String(v);
}

export type CoerceResult =
  | { ok: true; value: unknown }
  | { ok: false; err: string }
  /** Absent: an empty or null value for a field that is not text. */
  | { ok: true; drop: true };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function describe(v: unknown): string {
  if (Array.isArray(v)) return "a list";
  if (v === null) return "null";
  return typeof v === "object" ? "an object" : `a ${typeof v}`;
}

/**
 * One value against its schema. Text fields take strings; numbers and
 * booleans become the text the handler would make of them. A list or object
 * where text is declared is refused, because its text form is not what the
 * caller wrote. Numbers and booleans also accept their plain text spelling.
 */
export function coerceValue(schema: unknown, v: unknown, where: string): CoerceResult {
  if (!isPlainObject(schema)) return { ok: true, value: v };
  const type = schema.type;
  if (typeof type !== "string") return { ok: true, value: v };
  if (v === null || v === undefined) return { ok: true, drop: true };
  switch (type) {
    case "string":
      if (typeof v === "string") return { ok: true, value: v };
      if (typeof v === "number" || typeof v === "boolean") {
        return { ok: true, value: String(v) };
      }
      return { ok: false, err: `Argument "${where}" must be text, not ${describe(v)}.` };
    case "number":
    case "integer": {
      if (typeof v === "number" && Number.isFinite(v)) return { ok: true, value: v };
      if (typeof v === "string") {
        if (v.trim() === "") return { ok: true, drop: true };
        const n = Number(v.trim());
        if (Number.isFinite(n)) return { ok: true, value: n };
      }
      return { ok: false, err: `Argument "${where}" must be a number, not ${describe(v)}.` };
    }
    case "boolean":
      if (typeof v === "boolean") return { ok: true, value: v };
      if (typeof v === "string") {
        const t = v.trim().toLowerCase();
        if (t === "true" || t === "false") return { ok: true, value: t === "true" };
        if (t === "") return { ok: true, drop: true };
      }
      return { ok: false, err: `Argument "${where}" must be true or false, not ${describe(v)}.` };
    case "array": {
      if (!Array.isArray(v)) {
        return { ok: false, err: `Argument "${where}" must be a list, not ${describe(v)}.` };
      }
      const items = schema.items;
      let changed = false;
      const out: unknown[] = [];
      for (let i = 0; i < v.length; i++) {
        const r = coerceValue(items, v[i], `${where}[${i}]`);
        if (!r.ok) return r;
        if ("drop" in r) {
          changed = true;
          continue;
        }
        if (r.value !== v[i]) changed = true;
        out.push(r.value);
      }
      return { ok: true, value: changed ? out : v };
    }
    case "object": {
      if (!isPlainObject(v)) {
        return { ok: false, err: `Argument "${where}" must be an object, not ${describe(v)}.` };
      }
      const props = schema.properties;
      if (!isPlainObject(props)) return { ok: true, value: v };
      const r = coerceFields(props, v, `${where}.`);
      return r.ok ? { ok: true, value: r.value } : r;
    }
    default:
      return { ok: true, value: v };
  }
}

/** Every declared field of `obj`; undeclared fields are left as they are. */
export function coerceFields(
  props: Record<string, unknown>,
  obj: Record<string, unknown>,
  prefix = "",
): { ok: true; value: Record<string, unknown> } | { ok: false; err: string } {
  let out = obj;
  for (const key of Object.keys(obj)) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
    const r = coerceValue(props[key], obj[key], `${prefix}${key}`);
    if (!r.ok) return r;
    if ("drop" in r) {
      if (out === obj) out = { ...obj };
      delete out[key];
    } else if (r.value !== obj[key]) {
      if (out === obj) out = { ...obj };
      out[key] = r.value;
    }
  }
  return { ok: true, value: out };
}

/** The HTTP method a request tool sends, as its heading, risk check and
 *  handler all read it. */
export function requestMethod(args: Record<string, unknown>): string {
  return (argText(args.method) || "GET").toUpperCase();
}
