/* What the approval window shows for a call: every argument the call runs
 * with, in full, with hidden characters made visible, and who asked. */

import { hasOwnKey, ownValue } from "../own-key";
import { buildConfirmDiff } from "./diff";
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

const LABELS: Readonly<Record<string, string>> = {
  command: "Command",
  cwd: "Working folder",
  code: "Code",
  language: "Language",
  script: "Script",
  timeout_secs: "Time limit (seconds)",
  use_ollama: "May use your Ollama models",
  use_mac: "May use disks, the clipboard and app settings",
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
  replace_all: "Replace every match",
};

/** The heading for an argument: its label, or the key itself. */
function labelOf(key: string): string {
  return ownValue(LABELS, key) ?? key;
}

/** An argument the diff preview shows. For a list of entries: what one entry
 *  is called, and the text fields of each entry the diff renders. */
interface DiffShown {
  key: string;
  entries?: { noun: string; text: readonly string[] };
}

/** Arguments a dedicated preview (the diff) already shows. The preview is
 *  built by {@link buildConfirmDiff}, which never shortens what it covers. */
const SHOWN_AS_DIFF: Readonly<Record<string, readonly DiffShown[]>> = {
  write_file: [{ key: "content" }],
  write_files: [{ key: "files", entries: { noun: "file", text: ["path", "content"] } }],
  edit_file: [{ key: "old_string" }, { key: "new_string" }],
  multi_edit: [
    { key: "edits", entries: { noun: "edit", text: ["old_string", "new_string"] } },
  ],
  apply_patch: [{ key: "patch" }],
};

function isEntry(e: unknown): e is Record<string, unknown> {
  return e !== null && typeof e === "object" && !Array.isArray(e);
}

/** True when the diff preview renders `v` in full, apart from yes/no flags,
 *  which are listed one by one ({@link entryFlags}). */
function diffShows(v: unknown, shown: DiffShown): boolean {
  if (!shown.entries) return v == null || typeof v === "string";
  if (!Array.isArray(v)) return false;
  const text = shown.entries.text;
  return v.every(
    (e) =>
      isEntry(e) &&
      Object.entries(e).every(
        ([k, f]) =>
          f == null ||
          typeof f === "boolean" ||
          (typeof f === "string" && text.includes(k)),
      ),
  );
}

/** Each entry's yes/no flags (multi_edit's `replace_all`), listed as their
 *  own fields: the diff renders only the entries' text. */
function entryFlags(v: unknown, shown: DiffShown): ApprovalField[] {
  const entries = shown.entries;
  if (!entries || !Array.isArray(v)) return [];
  const out: ApprovalField[] = [];
  v.forEach((e, i) => {
    if (!isEntry(e)) return;
    for (const [k, f] of Object.entries(e)) {
      if (typeof f !== "boolean") continue;
      out.push({
        key: `${shown.key}.${i}.${k}`,
        label: `${labelOf(k)} (${entries.noun} ${i + 1})`,
        value: yesOrNo(f),
        block: false,
      });
    }
  });
  return out;
}

/** Shell-like tools: the working folder is shown even when not given. */
const RUNS_IN_FOLDER = new Set(["run_shell", "task_create", "run_code"]);

/** Fields always shown as a block, however short. */
const BLOCK_KEYS = new Set(["command", "code", "script", "body", "content", "prompt"]);

function yesOrNo(v: boolean): string {
  return v ? "Yes" : "No";
}

function asText(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2) ?? String(v);
  } catch {
    return String(v);
  }
}

/** The keys a tool declares, in schema order; null for MCP and unknown tools. */
function declaredKeys(name: string): string[] | null {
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
  const inDiff = (ownValue(SHOWN_AS_DIFF, name) ?? []).filter((d) =>
    diffShows(args[d.key], d),
  );
  const skip = new Set(inDiff.map((d) => d.key));
  const keys = (declared ?? Object.keys(args)).filter(
    (k) => !skip.has(k) && hasOwnKey(args, k),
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
    const arg = args[key];
    // A choice of the app's own tools reads as an answer to its label.
    const value = declared && typeof arg === "boolean" ? yesOrNo(arg) : asText(arg);
    out.push({
      key,
      label: labelOf(key),
      value,
      block: BLOCK_KEYS.has(key) || value.includes("\n") || value.length > 80,
    });
  }
  for (const d of inDiff) out.push(...entryFlags(args[d.key], d));
  if (RUNS_IN_FOLDER.has(name) && !keys.includes("cwd")) {
    out.push({
      key: "cwd",
      label: "Working folder",
      value: workspaceRoot ?? "(no workspace set: your home folder)",
      block: false,
    });
  }
  return out;
}

/** Everything the window shows for a call: the diff preview, if the tool has
 *  one, and every argument the preview does not cover. */
export interface ApprovalView {
  fields: ApprovalField[];
  diff: string | null;
}

/** The one place that pairs the preview with the arguments it stands in for,
 *  so the two together always hold the whole call. */
export function approvalView(
  name: string,
  args: Record<string, unknown>,
  workspaceRoot: string | null = null,
): ApprovalView {
  return {
    fields: approvalFields(name, args, workspaceRoot),
    diff: buildConfirmDiff(name, args),
  };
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
