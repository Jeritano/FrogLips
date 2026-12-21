/* How the run's messages look to the model. Every tool result that brings in
 * content is fenced with an id of its own, and role tokens are inert in every
 * message. The displayed and saved history keeps the original text. */

import type { Message } from "../../types";
import { contentOriginOf } from "./egress";
import {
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

/** Prepares one run's messages; ids and results stay the same across turns. */
export class WireMessages {
  #ids = new Map<string, string>();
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

  #idFor(m: Message): string {
    const key = m._tmpKey ?? m.tool_call_id;
    if (!key) return newFenceId();
    let id = this.#ids.get(key);
    if (!id) {
      id = newFenceId();
      this.#ids.set(key, id);
    }
    return id;
  }

  #convert(m: Message): Message {
    const text = m.content ?? "";
    if (m.role === "tool") {
      const tool = m.tool_name || "unknown";
      const content = isFencedToolOutput(tool)
        ? fenceToolOutput(tool, text, this.#idFor(m))
        : neutralizeRoleTokens(text, { fenceTags: true });
      return { ...m, content };
    }
    const content = neutralizeRoleTokens(text, { fenceTags: false });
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
  const fields = COPIED_TEXT_FIELDS[tool];
  return fields ? restore(args, fields) : args;
}
