/* What the approval window shows for a call: every argument the call runs
 * with, in full, with hidden characters made visible, and who asked. */

import { declaredProperties } from "./dispatch";
import { readPatchHeaders } from "./patch-headers";
import { CONTROL_CLASS, INVISIBLE_CLASS } from "./untrusted-fence";
import type { RunOrigin } from "./types";

/** One argument as shown. `block` = multi-line monospace box. */
export interface ApprovalField {
  key: string;
  label: string;
  value: string;
  block: boolean;
}

/** A run of text: plain, or one hidden character shown by its code point. */
export type RevealedPart = { text: string; hidden: false } | { text: string; hidden: true };

const HIDDEN_RE = new RegExp(`[${INVISIBLE_CLASS}${CONTROL_CLASS}\\r]`, "gu");

const NAMED: Record<number, string> = {
  0x0d: "CR",
  0x1b: "ESC",
  0x200b: "ZWSP",
  0x200c: "ZWNJ",
  0x200d: "ZWJ",
  0x200e: "LRM",
  0x200f: "RLM",
  0x202a: "LRE",
  0x202b: "RLE",
  0x202c: "PDF",
  0x202d: "LRO",
  0x202e: "RLO",
  0x2066: "LRI",
  0x2067: "RLI",
  0x2068: "FSI",
  0x2069: "PDI",
  0x2028: "LSEP",
  0x2029: "PSEP",
  0xfeff: "BOM",
};

function labelFor(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0;
  return `⟦${NAMED[cp] ?? `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`}⟧`;
}

/** Split text so every hidden, bidi or control character stands on its own,
 *  replaced by a visible label. Newlines and tabs stay as they are. */
export function revealHidden(text: string): RevealedPart[] {
  const parts: RevealedPart[] = [];
  let last = 0;
  for (const m of text.matchAll(HIDDEN_RE)) {
    const at = m.index ?? 0;
    if (at > last) parts.push({ text: text.slice(last, at), hidden: false });
    parts.push({ text: labelFor(m[0]), hidden: true });
    last = at + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), hidden: false });
  return parts;
}

/** Number of hidden characters in `text`. */
export function countHidden(text: string): number {
  return [...text.matchAll(HIDDEN_RE)].length;
}

const LABELS: Record<string, string> = {
  command: "Command",
  cwd: "Working folder",
  code: "Code",
  language: "Language",
  script: "Script",
  timeout_secs: "Time limit (seconds)",
  url: "Address",
  method: "Method",
  headers: "Headers",
  body: "Body",
  query: "Query",
  api: "Saved API",
  path: "Path",
  text: "Text",
  keys: "Keys",
  value: "Value",
  selector: "Element",
  content: "Content",
  files: "File entries",
  prompt: "Task",
  preset: "Preset",
  mode: "Mode",
  steps: "Steps",
  name: "Name",
  message: "Message",
  title: "Title",
  id: "Id",
};

/** Arguments a dedicated preview (the diff) already shows. */
const SHOWN_AS_DIFF: Record<string, readonly string[]> = {
  write_file: ["content"],
  write_files: ["files"],
  edit_file: ["old_string", "new_string"],
  multi_edit: ["edits"],
  apply_patch: ["patch"],
};

/** True when the diff preview renders `v` in full: text, or a list of
 *  entries whose own fields are all text. */
function diffShows(v: unknown): boolean {
  if (v == null || typeof v === "string") return true;
  if (!Array.isArray(v)) return false;
  return v.every(
    (e) =>
      e !== null &&
      typeof e === "object" &&
      !Array.isArray(e) &&
      Object.values(e as Record<string, unknown>).every(
        (f) => f == null || typeof f === "string" || typeof f === "boolean",
      ),
  );
}

/** Shell-like tools: the working folder is shown even when not given. */
const RUNS_IN_FOLDER = new Set(["run_shell", "task_create", "run_code"]);

/** Fields always shown as a block, however short. */
const BLOCK_KEYS = new Set(["command", "code", "script", "body", "content", "prompt"]);

function asText(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2) ?? String(v);
  } catch {
    return String(v);
  }
}

/** The keys a tool declares, in schema order; null for MCP and unknown tools. */
export function declaredKeys(name: string): string[] | null {
  const props = declaredProperties(name);
  return props ? Object.keys(props) : null;
}

/** Every file a multi-file write or patch touches, in order. */
export function targetPaths(name: string, args: Record<string, unknown>): string[] {
  if (name === "write_files" && Array.isArray(args.files)) {
    return (args.files as unknown[]).map((f) =>
      f && typeof f === "object" ? asText((f as Record<string, unknown>).path ?? "(no path)") : "(no path)",
    );
  }
  if (name === "apply_patch" && typeof args.patch === "string") {
    const out: string[] = [];
    for (const { path } of readPatchHeaders(args.patch).headers) {
      if (path && path !== "/dev/null" && !out.includes(path)) out.push(path);
    }
    return out;
  }
  return [];
}

/**
 * Every argument of the call, in full. Built-in tools list only the keys their
 * schema declares (others never reach the tool); MCP and unknown tools list
 * every key, because their server decides what each one does.
 */
export function approvalFields(
  name: string,
  args: Record<string, unknown>,
  workspaceRoot: string | null = null,
): ApprovalField[] {
  const declared = declaredKeys(name);
  // Only text the diff can render is left to it; anything else is listed.
  const skip = new Set(
    (SHOWN_AS_DIFF[name] ?? []).filter((k) => diffShows(args[k])),
  );
  const keys = (declared ?? Object.keys(args)).filter(
    (k) => !skip.has(k) && Object.prototype.hasOwnProperty.call(args, k),
  );
  const out: ApprovalField[] = [];
  const paths = targetPaths(name, args);
  if (paths.length) {
    // Its own key: the raw `files` argument may be listed as well.
    out.push({
      key: "targets",
      label: `Files (${paths.length})`,
      value: paths.join("\n"),
      block: true,
    });
  }
  for (const key of keys) {
    const value = asText(args[key]);
    out.push({
      key,
      label: LABELS[key] ?? key,
      value,
      block: BLOCK_KEYS.has(key) || value.includes("\n") || value.length > 80,
    });
  }
  if (RUNS_IN_FOLDER.has(name) && !keys.includes("cwd")) {
    out.push({
      key: "cwd",
      label: "Working folder",
      value: workspaceRoot ?? "(no workspace set: the app's own folder)",
      block: false,
    });
  }
  return out;
}

/** "this chat", "Flow card "Daily report"", "a subagent of this chat: …". */
export function describeOrigin(origin: RunOrigin | undefined): string {
  if (!origin) return "an agent run";
  const label = origin.label?.trim();
  switch (origin.kind) {
    case "chat":
      return label ? `the chat "${label}"` : "this chat";
    case "flow":
      return label ? `Flow card "${label}"` : "a Flow card";
    case "remote":
      return label ? `a remote chat (${label})` : "a remote chat";
    case "subagent": {
      const parent = describeOrigin(origin.parent);
      return label ? `a subagent of ${parent}, working on "${label}"` : `a subagent of ${parent}`;
    }
    default:
      return label || "an agent run";
  }
}
