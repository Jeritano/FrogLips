/* ── Streaming tool-call accumulation ──────────────────────────────────────
 *
 * Both Ollama and the OpenAI-compatible MLX endpoint emit tool_calls in
 * pieces — a slot with `function.name` first, then later slots with
 * `function.arguments` fragments, keyed by array index. These helpers merge
 * the chunks into whole `ToolCall`s.
 */

import type { ToolCall } from "../../types";
import { hasOwnKey } from "../own-key";
import type { PartialToolCall } from "./stream-types";

/**
 * Upper bound on streaming tool-call slots accumulated in a single turn. The
 * slot index is supplied by the LLM backend on the wire; a misbehaving cloud
 * route or buggy server could send a huge `index` (e.g. 1_000_000), which
 * `acc[index] = slot` would turn into a giant sparse array. No real turn emits
 * anywhere near this many parallel tool calls, so anything past the cap is
 * treated as out-of-range and folded back to the array-position fallback. Low /
 * bug+perf hardening: bounds memory and avoids sparse-array blowups regardless
 * of upstream behavior.
 */
export const MAX_TOOL_CALL_SLOTS = 256;

/**
 * Resolve which accumulator slot a streaming tool_call chunk belongs to.
 *
 * Servers disagree on where the slot index lives:
 *   - OpenAI-style deltas (MLX /v1/chat/completions) put it TOP-LEVEL: `tc.index`.
 *   - Ollama Cloud nests it under the function: `tc.function.index`, and sends
 *     each complete tool call on its own NDJSON line (a 1-element array each).
 *
 * Reading only `tc.index` made every cloud tool call resolve to the array-
 * position fallback (always 0, since each line holds one call) — so a turn with
 * N tool calls collapsed into slot 0, the 2nd clobbering the 1st. A multi-tool
 * agent turn then lost all but the last call (or corrupted to zero), which
 * surfaced as "0 tools" and the model narrating instead of acting. Prefer the
 * explicit index from EITHER shape; fall back to array position only when
 * neither is present.
 */
export function toolCallIndex(
  tc: {
    index?: number;
    // `name`/`arguments` are listed so a wire `ToolCall["function"]` (which
    // carries them) structurally satisfies this param — TS's weak-type check
    // rejects an `{ index?: number }`-only shape against an object that has no
    // `index`. We only read `index`.
    function?: { index?: number; name?: string; arguments?: unknown } | null;
  },
  fallback: number,
): number {
  // Only trust a wire index that is a non-negative integer within the slot
  // cap; a non-finite/negative/oversized value (from a buggy or hostile
  // backend) would otherwise create a sparse accumulator. Fall back to the
  // array position when neither shape carries a valid index.
  const valid = (n: number): boolean =>
    Number.isInteger(n) && n >= 0 && n < MAX_TOOL_CALL_SLOTS;
  if (typeof tc.index === "number") {
    if (valid(tc.index)) return tc.index;
  } else if (tc.function && typeof tc.function.index === "number") {
    if (valid(tc.function.index)) return tc.function.index;
  }
  return fallback;
}

/**
 * Merge an incoming tool_call chunk into the accumulator slot at `index`.
 * Some servers emit `arguments` as a string fragment (concat), others as a
 * full object (replace). Both forms are handled.
 */
export function mergeToolCallChunk(
  acc: PartialToolCall[],
  index: number,
  chunk: Partial<ToolCall> & { function?: Partial<ToolCall["function"]> },
): void {
  // Defensive cap: even though toolCallIndex validates the wire index, guard
  // here too so any out-of-range index (e.g. a raw value passed directly)
  // can't balloon the accumulator into a giant sparse array. Clamp to the last
  // slot rather than dropping the chunk, so its data isn't silently lost.
  if (!Number.isInteger(index) || index < 0) index = 0;
  if (index >= MAX_TOOL_CALL_SLOTS) index = MAX_TOOL_CALL_SLOTS - 1;
  let slot = acc[index];
  if (!slot) {
    slot = { function: { name: "", arguments: undefined } };
    acc[index] = slot;
  }
  // Ids and names are text; any other value from the wire is ignored, so a
  // slot that never gets a text name is dropped at finalize.
  if (typeof chunk.id === "string") slot.id = chunk.id;
  if (chunk.type !== undefined) slot.type = chunk.type;
  if (chunk.function) {
    const name: unknown = chunk.function.name;
    if (typeof name === "string" && name !== "") {
      slot.function.name = name;
    }
    if (chunk.function.arguments !== undefined) {
      const a = chunk.function.arguments;
      if (typeof a === "string") {
        slot.function._argStr = (slot.function._argStr ?? "") + a;
        // Attempt to keep arguments parsed as we go; final pass below cleans up.
        slot.function.arguments = slot.function._argStr;
      } else if (a && typeof a === "object") {
        // Object form — replace (Ollama tends to send the whole object in one chunk).
        slot.function.arguments = a as Record<string, unknown>;
        slot.function._argStr = undefined;
      }
    }
  }
}

export interface ArgRepair {
  repaired: Record<string, unknown>;
  /** Which syntax fix recovered it (for audit/telemetry). */
  kind: string;
}

/** The closing marks for each mark that can open a string. */
const STRING_QUOTES: Record<string, string> = {
  '"': '"',
  "'": "'",
  "“": '”"',
  "”": '”"',
  "‘": "’'",
  "’": "’'",
};

/** Straighten curly quotes that delimit strings and drop trailing commas,
 *  leaving the text inside every string exactly as it was. */
function fixOutsideStrings(s: string): string {
  const straight = (q: string) => ("“”\"".includes(q) ? '"' : "'");
  let out = "";
  let closers = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (closers) {
      if (c === "\\") {
        out += c + (s[++i] ?? "");
      } else if (closers.includes(c)) {
        out += straight(c);
        closers = "";
      } else {
        out += c;
      }
    } else if (hasOwnKey(STRING_QUOTES, c)) {
      out += straight(c);
      closers = STRING_QUOTES[c];
    } else if (c !== "," || !/^\s*[}\]]/.test(s.slice(i + 1))) {
      out += c;
    }
  }
  return out;
}

/**
 * Best-effort recovery of malformed tool-call arguments that weak models emit —
 * PURE SYNTAX only (never invents or renames fields, never touches the tool
 * name). Tries, in order: strip a ```json fence, straighten smart quotes, drop
 * trailing commas, single→double quotes (only when no double quotes are
 * present, so strings containing apostrophes aren't corrupted), and wrap a
 * brace-less `key: "val"` object. Returns the parsed object + which fix worked,
 * or null if still unparseable (caller falls back to the raw string, today's
 * behavior). Lets a qwen-abliterated / gemma tool call succeed instead of
 * burning an iteration on a `bad_arguments` reject.
 */
export function attemptRepairArgs(raw: string): ArgRepair | null {
  if (typeof raw !== "string") return null;
  const s0 = raw.trim();
  if (!s0) return null;

  const tryParse = (candidate: string, kind: string): ArgRepair | null => {
    try {
      const p = JSON.parse(candidate);
      if (p && typeof p === "object" && !Array.isArray(p)) {
        return { repaired: p as Record<string, unknown>, kind };
      }
    } catch {
      /* keep trying */
    }
    return null;
  };

  // 1. Strip a markdown code fence the model wrapped the JSON in.
  let s = s0;
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) {
    s = fence[1].trim();
    const r = tryParse(s, "fence");
    if (r) return r;
  }

  // 2. Smart quotes used as delimiters → straight.
  // 3. Trailing commas before } or ].
  // Both only outside string values, which may hold file content.
  s = fixOutsideStrings(s);
  {
    const r = tryParse(s, "syntax");
    if (r) return r;
  }

  // 4. Single-quoted → double-quoted, ONLY when no double quotes exist (so a
  //    legit apostrophe inside a double-quoted string isn't mangled).
  if (!s.includes('"') && s.includes("'")) {
    const r = tryParse(s.replace(/'/g, '"'), "single-quotes");
    if (r) return r;
  }

  // 5. Brace-less object: `path: "x", recursive: true` → wrap in braces.
  if (!s.startsWith("{")) {
    const wrapped = `{${s}}`;
    const r = tryParse(wrapped, "naked-object");
    if (r) return r;
    if (!wrapped.includes('"') && wrapped.includes("'")) {
      const r2 = tryParse(wrapped.replace(/'/g, '"'), "naked-object");
      if (r2) return r2;
    }
  }

  return null;
}

/** Collapse accumulated partial slots into final, routable `ToolCall`s. */
export function finalizeToolCalls(acc: PartialToolCall[]): ToolCall[] {
  const out: ToolCall[] = [];
  for (const slot of acc) {
    if (!slot) continue;
    // Drop slots whose name never arrived as text — such a tool_call is
    // unroutable and would crash dispatch / pollute the audit log.
    if (typeof slot.function.name !== "string" || !slot.function.name) continue;
    // Default to an empty-object literal (string form) when no arguments
    // arrived. Downstream serializers (toOllamaMessages, MLX, native) all
    // need a valid JSON object string; an empty `""` would re-trip cloud
    // routing's "Value looks like object, but can't find closing '}'" reject.
    let args: Record<string, unknown> | string = "{}";
    if (slot.function._argStr !== undefined) {
      // String form — try to JSON.parse, fall back to raw string (dispatch.parseArgs handles both).
      const s = slot.function._argStr;
      try {
        const parsed = JSON.parse(s);
        args = parsed && typeof parsed === "object" ? parsed : s;
      } catch {
        // Weak models often emit near-JSON (fences, smart quotes, trailing
        // commas, single quotes). Try a pure-syntax repair before falling back
        // to the raw string (which dispatch would reject as bad_arguments).
        const repaired = attemptRepairArgs(s);
        args = repaired ? repaired.repaired : s;
      }
    } else if (
      slot.function.arguments &&
      typeof slot.function.arguments === "object"
    ) {
      args = slot.function.arguments as Record<string, unknown>;
    }
    // Mint a stable, schema-safe id. Two failure modes drove this:
    //   1. Empty id — Ollama cloud routing enforces OpenAI's pairing rule
    //      that each `role:"tool"` result reference the assistant's
    //      `tool_calls[].id`; an empty id makes the linkage ambiguous and
    //      trips "Value looks like object, but can't find closing '}'".
    //   2. Funky id from the upstream model — e.g. kimi-k2.6:cloud returns
    //      ids like `functions.web_search:0`. Cloud routers tokenize ids
    //      and reject anything outside `[A-Za-z0-9_-]`; the dot+colon body
    //      gets reflected back as the same opaque 400. Replace any id with
    //      disallowed characters with a fresh `call_<8>`. The matching
    //      `role:"tool"` result message is pushed *after* this finalize
    //      step (in `runner.pushToolResult`), copying `tc.id` directly —
    //      so the sanitized id round-trips on both sides.
    const SAFE_ID = /^[A-Za-z0-9_-]+$/;
    // Audit L-A1 (2026-05-28): use crypto.randomUUID like the other id
    // mint sites (subagent.makeId, dispatch opIds). The previous
    // Math.random().toString(36).slice(...) gave ~41 bits of entropy —
    // negligible collision risk within a run but a needless inconsistency.
    const id =
      typeof slot.id === "string" && SAFE_ID.test(slot.id)
        ? slot.id
        : `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
    out.push({
      id,
      type: "function",
      function: {
        name: slot.function.name,
        arguments: args,
      },
    });
  }
  return out;
}
