/* How the run's messages look to the model. Every tool result that brings in
 * content, and every file dropped or picked into a message, is fenced with an
 * id of its own, and role tokens are inert in every message. The displayed
 * and saved history keeps the original text. */

import type { Message } from "../../types";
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
      return { ...m, content };
    }
    // App fences in a user turn (reference data) stay live; a file's own
    // fence tags are made inert inside its fence.
    const files =
      m.role === "user"
        ? mapAttachmentBodies(text, (body, i) => fenceAttachedFile(body, fenceIdFor(m, i)))
        : text;
    const content = neutralizeRoleTokens(files, { fenceTags: false });
    return content === text ? m : { ...m, content };
  }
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
