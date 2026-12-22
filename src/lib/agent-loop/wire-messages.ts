/* How the run's messages look to the model. Every tool result that brings in
 * content, and every file dropped or picked into a message, is fenced with an
 * id of its own, and role tokens are inert in every field a chat template
 * prints: message text, replayed tool-call ids, names and arguments, and tool
 * names and call ids of results. Rows imported from a backup lose the
 * characters a reader cannot see.
 * The displayed and saved history keeps the original text. */

import type { Message, ToolCall } from "../../types";
import { stripHiddenChars } from "../hidden-text";
import { ownValue } from "../own-key";
import { contentOriginOf } from "./egress";
import { mapAttachmentBodies } from "./outside-text";
import {
  fenceAttachedFile,
  fenceToolOutput,
  neutralizeRoleTokens,
  newFenceId,
  restoreNeutralized,
} from "./untrusted-fence";

/** Tools whose result is the user's own answer rather than outside content. */
const USER_ANSWER_TOOLS: ReadonlySet<string> = new Set(["ask_user"]);

/** True when the result of `tool` reaches the model inside a fence. */
export function isFencedToolOutput(tool: string): boolean {
  return !USER_ANSWER_TOOLS.has(tool) && contentOriginOf(tool) !== "none";
}

/** Most rows whose fence id is remembered for the session. */
const FENCE_ID_CAP = 4096;

/**
 * Fence ids by row for the whole session, so a tool result keeps the same
 * fence on every later send and the model's prompt cache still matches.
 */
const sessionFenceIds = new Map<string, string>();

function rowKey(m: Message): string | null {
  if (m._tmpKey) return `t:${m._tmpKey}`;
  if (m.id != null) return `r:${m.conversation_id}:${m.id}`;
  if (m.tool_call_id) {
    return `c:${m.conversation_id}:${m.tool_call_id}:${m.tool_name ?? ""}:${(m.content ?? "").length}`;
  }
  return null;
}

/** The fence id of a row, or of its `part`-th inserted file: the same on
 *  every send of this session. */
function fenceIdFor(m: Message, part?: number): string {
  const row = rowKey(m);
  if (!row) return newFenceId();
  const key = part == null ? row : `${row}#file${part}`;
  let id = sessionFenceIds.get(key);
  if (id) {
    // Refresh its place so rows still in use are dropped last.
    sessionFenceIds.delete(key);
  } else {
    id = newFenceId();
  }
  sessionFenceIds.set(key, id);
  while (sessionFenceIds.size > FENCE_ID_CAP) {
    sessionFenceIds.delete(sessionFenceIds.keys().next().value as string);
  }
  return id;
}

/** Prepares one run's messages; ids and results stay the same across turns,
 *  and a row's fence id stays the same across runs and plain sends. */
export class WireMessages {
  #done = new WeakMap<Message, Message>();

  prepare(messages: readonly Message[]): Message[] {
    return messages.map((m) => {
      let out = this.#done.get(m);
      if (!out) {
        out = this.#convert(m);
        this.#done.set(m, out);
      }
      return out;
    });
  }

  #convert(m: Message): Message {
    const text = m.content ?? "";
    if (m.role === "tool") {
      const tool = m.tool_name || "unknown";
      const content = isFencedToolOutput(tool)
        ? fenceToolOutput(tool, text, fenceIdFor(m))
        : neutralizeRoleTokens(text, { fenceTags: true });
      const out: Message = { ...m, content };
      if (m.tool_name) out.tool_name = inertText(m.tool_name);
      if (m.tool_call_id != null) out.tool_call_id = inertText(m.tool_call_id);
      return out;
    }
    const shown = m.provenance?.imported === true ? stripHiddenChars(text) : text;
    // App fences in a user turn (reference data) stay live; a file's own
    // fence tags are made inert inside its fence.
    const files =
      m.role === "user"
        ? mapAttachmentBodies(shown, (body, i) => fenceAttachedFile(body, fenceIdFor(m, i)))
        : shown;
    const content = neutralizeRoleTokens(files, { fenceTags: false });
    const calls = m.tool_calls?.length ? inertToolCalls(m.tool_calls) : m.tool_calls;
    if (content === text && calls === m.tool_calls) return m;
    return { ...m, content, ...(calls ? { tool_calls: calls } : {}) };
  }
}

/** Text with its role tokens made inert. */
function inert(text: string): string {
  return neutralizeRoleTokens(text, { fenceTags: false });
}

/** A field a template prints as text: any other value is written out as
 *  JSON first, then its role tokens are made inert. */
function inertText(v: unknown): string {
  if (typeof v === "string") return inert(v);
  let json: string | undefined;
  try {
    json = JSON.stringify(v);
  } catch {
    json = undefined;
  }
  return inert(json ?? "");
}

/** Every key and string in a parsed argument value, made inert; the same
 *  object when nothing changed. */
function inertValue(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return inert(v);
  if (v === null || typeof v !== "object") return v;
  if (depth > 64) {
    // Past any real argument shape: treat the rest as one piece of text.
    const json = JSON.stringify(v);
    const safe = inert(json);
    return safe === json ? v : safe;
  }
  if (Array.isArray(v)) {
    let changed = false;
    const out = v.map((e) => {
      const r = inertValue(e, depth + 1);
      if (r !== e) changed = true;
      return r;
    });
    return changed ? out : v;
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
    const key = inert(k);
    const r = inertValue(e, depth + 1);
    if (key !== k || r !== e) changed = true;
    out[key] = r;
  }
  return changed ? out : v;
}

/** `text` with every bare `NaN`, `Infinity` and `-Infinity` outside a string
 *  written as `null`; one linear pass, strings left as they are. */
function nullConstants(text: string): string {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      // A string runs to the next quote that is not escaped.
      for (i++; i < text.length; i++) {
        const d = text.charCodeAt(i);
        if (d === 0x5c) i++;
        else if (d === 0x22) break;
      }
      i++;
      continue;
    }
    const len = text.startsWith("NaN", i)
      ? 3
      : text.startsWith("Infinity", i)
        ? 8
        : text.startsWith("-Infinity", i)
          ? 9
          : 0;
    if (len) {
      parts.push(text.slice(start, i), "null");
      i += len;
      start = i;
    } else {
      i++;
    }
  }
  parts.push(text.slice(start));
  return parts.join("");
}

/**
 * Arguments as the template will print them. A JSON string is read first, the
 * way a server reads it before it renders, so a token written with JSON
 * escapes is caught too; unchanged arguments keep their exact text. What goes
 * out is always plain JSON: the number words `NaN` and `Infinity`, which some
 * readers take, become null, and text no reader takes becomes an empty object.
 */
function inertArguments(args: ToolCall["function"]["arguments"]): ToolCall["function"]["arguments"] {
  if (typeof args !== "string") {
    return inertValue(args) as ToolCall["function"]["arguments"];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    if (!/NaN|Infinity/.test(args)) return "{}";
    try {
      return JSON.stringify(inertValue(JSON.parse(nullConstants(args))));
    } catch {
      return "{}";
    }
  }
  const out = inertValue(parsed);
  return out === parsed ? inert(args) : JSON.stringify(out);
}

/** Replayed tool calls with role tokens inert in their ids, names and
 *  arguments, each name and id as text; the same array when nothing changed.
 *  A result row's `tool_call_id` gets the same rewrite, so pairs still match. */
function inertToolCalls(calls: ToolCall[]): ToolCall[] {
  let changed = false;
  const out = calls.map((tc) => {
    const fn = tc?.function;
    if (!fn) return tc;
    const id = tc.id == null ? tc.id : inertText(tc.id);
    const name = inertText(fn.name);
    const args = inertArguments(fn.arguments);
    if (id === tc.id && name === fn.name && args === fn.arguments) return tc;
    changed = true;
    return { ...tc, id, function: { ...fn, name, arguments: args } };
  });
  return changed ? out : calls;
}

/** One send's history as a model receives it, outside an agent run too: a
 *  plain chat that follows an agent turn re-sends its tool results. */
export function wireHistory(messages: readonly Message[]): Message[] {
  return new WireMessages().prepare(messages);
}

/** File-writing arguments that may hold text copied from a tool result. */
const COPIED_TEXT_FIELDS: Record<string, readonly string[]> = {
  write_file: ["content"],
  edit_file: ["old_string", "new_string"],
  apply_patch: ["patch"],
};

/**
 * Undo the role-token breakers in the text a file tool writes or matches, so
 * an edit copied from a fenced read still finds the original bytes.
 */
export function restoreCopiedText(
  tool: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const restore = (o: Record<string, unknown>, fields: readonly string[]) => {
    let out = o;
    for (const f of fields) {
      const v = o[f];
      if (typeof v !== "string") continue;
      const r = restoreNeutralized(v);
      if (r !== v) out = out === o ? { ...o, [f]: r } : { ...out, [f]: r };
    }
    return out;
  };
  const listOf = (key: string, fields: readonly string[]) => {
    const list = args[key];
    if (!Array.isArray(list)) return args;
    let changed = false;
    const next = list.map((e) => {
      if (!e || typeof e !== "object" || Array.isArray(e)) return e;
      const r = restore(e as Record<string, unknown>, fields);
      if (r !== e) changed = true;
      return r;
    });
    return changed ? { ...args, [key]: next } : args;
  };
  if (tool === "multi_edit") return listOf("edits", ["old_string", "new_string"]);
  if (tool === "write_files") return listOf("files", ["content"]);
  const fields = ownValue(COPIED_TEXT_FIELDS, tool);
  return fields ? restore(args, fields) : args;
}
