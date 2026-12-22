import { api } from "../tauri-api";
import { logDiag } from "../diagnostics";
import type { AuditApproval, AuditOutcome, ToolCall } from "../../types";
import { dispatchMcpTool, isMcpToolName } from "./mcp-tools";
import { looksLikeSecret } from "../memory-client";
import {
  SECRET_MASK,
  redactSecretText,
  redactSecretValue,
} from "../secret-redact";
import { DRY_RUN_READ_ONLY, DRY_RUN_TOOLS, dryRunExecute } from "./dry-run";
import { REGISTRY_BY_NAME, TOOL_REGISTRY } from "./tool-registry";
import { lazyDerivedSet } from "./lazy-set";
import type { EgressGuard } from "./egress";
import type { ComputerUseTarget, RunOrigin, UndoTarget } from "./types";
import {
  DEFAULT_PERMISSIONS,
  checkToolPermission,
  type ToolPermissions,
} from "./permissions";
import { toolTargets } from "./tool-targets";
import { restoreCopiedText } from "./wire-messages";
import { maskAllHeld } from "./held-answers";
import { argText, coerceFields, requestMethod } from "./tool-args";
import { canonicalWebUrl, URL_ARGUMENT_TOOLS } from "./url-safety";
import { ownValue } from "../own-key";

// Re-exported for importers that resolve them from `./dispatch`.
export { classifyToolRisk } from "./risk";
export { dryRunValidateUrl } from "./url-safety";
// `safeCalculate` (the `calculate` tool's shunting-yard evaluator) now lives in
// its own module; re-export so existing importers (`tool-registry.ts`, tests)
// keep resolving it from `./dispatch`.
export { safeCalculate } from "./tool-handlers/calculator";

// ── Classifier Sets — DERIVED from TOOL_REGISTRY ────────────────────────────
//
// These Sets ARE the danger gate. Their membership used to be hand-maintained
// literals here; they are now derived from the per-tool descriptor flags in
// `tool-registry.ts` (the single source of truth). The `registry-consistency`
// test pins each derived Set against the original frozen literals, so a wrong
// flag in the registry fails CI rather than silently changing the gate.
//
//   • DANGEROUS_TOOLS  ← descriptor.dangerous     (confirmation-modal gate)
//   • WRITE_TOOLS      ← descriptor.writeTool      (blanket-write eligible)
//   • IRREVERSIBLE_TOOLS ← descriptor.irreversible (never blanket-approve)
//   • OUTLIVES_RUN_TOOLS ← descriptor.outlivesRun  (a person approves each call)
//
// The rationale comments for each membership live in tool-registry.ts beside
// the descriptor flag they justify.

/**
 * Tools whose execution shows a confirmation modal. Membership is the ONLY
 * thing that surfaces the modal — the Rust side binds the token, but the
 * renderer mints it inline, so a tool missing here runs unconfirmed.
 */
export const DANGEROUS_TOOLS = lazyDerivedSet(() =>
  TOOL_REGISTRY.filter((d) => d.dangerous).map((d) => d.name),
);
export const SHELL_TOOL = "run_shell";

/**
 * Write-class tools eligible for blanket session approval ("Approve all
 * writes this session"). Excludes the IRREVERSIBLE_TOOLS (delete/kill/undo)
 * even though they mutate — those always require a fresh confirmation.
 */
export const WRITE_TOOLS = lazyDerivedSet(() =>
  TOOL_REGISTRY.filter((d) => d.writeTool).map((d) => d.name),
);

/**
 * Tools that are NEVER eligible for blanket session approval — every call
 * always requires an explicit user confirmation, even when "Approve all
 * writes this session" or "Approve all shell this session" is on. The
 * common theme: the operation is either irreversible (delete, kill,
 * undo-of-undo) or its blast radius is too easy to misestimate from a
 * single JSON-blob preview.
 */
export const IRREVERSIBLE_TOOLS = lazyDerivedSet(() =>
  TOOL_REGISTRY.filter((d) => d.irreversible).map((d) => d.name),
);

/**
 * Tools whose effect outlasts the run: saving a memory, setting the clipboard,
 * saving or deleting a workflow skill. A person approves every call; no
 * blanket, per-run, policy or unattended (Flow) approval covers them.
 */
export const OUTLIVES_RUN_TOOLS = lazyDerivedSet(() =>
  TOOL_REGISTRY.filter((d) => d.outlivesRun).map((d) => d.name),
);

/**
 * Gated macOS "Computer Use" tools (cu_*). Derived from the registry category.
 * The runner advertises + permits them ONLY when `settings.computer_use_enabled`
 * is on — system-prompt.ts drops them from the advertised list and runner.ts
 * hard-blocks any call when the mode is off (defense in depth: a model that
 * hallucinates the tool name still can't drive the desktop).
 */
export const COMPUTER_USE_TOOLS = lazyDerivedSet(() =>
  TOOL_REGISTRY.filter((d) => d.category === "Computer Use").map((d) => d.name),
);
/** The perception tool whose result carries a base64 image to re-attach as a
 *  vision message for the model (see runner.ts). */
export const CU_SCREENSHOT_TOOL = "cu_screenshot";

/* ── Human-readable confirmation summary ── */

/** Clamp a free-form string for the one-line summary. The approval window
 *  shows every argument in full below it (approval-view.ts). */
function clampSummary(s: string, max = 140): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

/**
 * One-line, plain-English heading for a tool call ("Run shell: npm test"). It
 * reads only keys the tool's schema declares, so a model cannot choose the
 * wording with an extra argument. The approval window lists every argument in
 * full beneath it.
 */
export function summarizeToolCall(
  name: string,
  args: Record<string, unknown>,
): string {
  // Read the way the handlers read them (tool-args.ts).
  const str = (k: string): string => argText(args[k]);
  const point = (x: string, y: string): string =>
    `${Number(args[x] ?? 0)}, ${Number(args[y] ?? 0)}`;
  // Every file a multi-file call touches, however many there are.
  const files = (): string => {
    const { writes, complete } = toolTargets(name, args);
    return writes.length > 0
      ? `${writes.length} file${writes.length === 1 ? "" : "s"}: ${writes.join(", ")}${complete ? "" : " (and some without a path)"}`
      : "(files could not be determined)";
  };
  // What a request sends besides its address.
  const sentBody = (): string => {
    const body = argText(args.body);
    return body ? ` — sends body: ${clampSummary(body)}` : "";
  };
  const sentQuery = (): string => {
    const q = args.query;
    if (!q || typeof q !== "object") return "";
    const pairs = Object.entries(q as Record<string, unknown>).map(
      ([k, v]) => `${k}=${String(v)}`,
    );
    return pairs.length > 0 ? `?${clampSummary(pairs.join("&"))}` : "";
  };
  switch (name) {
    case "run_shell":
      return `Run shell: ${clampSummary(str("command")) || "(empty command)"}`;
    case "run_code": {
      const lang = str("language") || "code";
      return `Run ${lang}: ${clampSummary(str("code")) || "(empty)"}`;
    }
    case "applescript_run":
      return `Run AppleScript: ${clampSummary(str("script")) || "(empty)"}`;
    case "write_file":
      return `Write file: ${str("path") || "(no path)"}`;
    case "write_files":
      return `Write ${files()}`;
    case "edit_file":
      return `Edit file: ${str("path") || "(no path)"}`;
    case "multi_edit": {
      const n = Array.isArray(args.edits) ? args.edits.length : 0;
      return `Edit file: ${str("path") || "(no path)"} (${n} change${n === 1 ? "" : "s"})`;
    }
    case "apply_patch":
      return `Apply patch to ${files()}`;
    case "make_dir":
      return `Create directory: ${str("path") || "(no path)"}`;
    case "move_path":
      return `Move: ${str("from") || "?"} → ${str("to") || "?"}`;
    case "copy_path":
      return `Copy: ${str("from") || "?"} → ${str("to") || "?"}`;
    case "delete_path":
      return `${args.recursive === true ? "Recursively delete" : "Delete"}: ${str("path") || "(no path)"}`;
    case "format_code":
      return `Format file: ${str("path") || "(no path)"}`;
    case "kill_process": {
      const sig =
        typeof args.signal === "string" ? args.signal.toUpperCase() : "TERM";
      const pid = typeof args.pid === "number" ? args.pid : "?";
      return `Kill process: SIG${sig} → pid ${pid}`;
    }
    case "agent_undo":
      return "Undo the most recent agent file change (a write, edit, move, copy or delete)";
    case "git_commit":
      return `Git commit: ${clampSummary(str("message")) || "(no message)"}`;
    case "http_request":
      return `${requestMethod(args)} ${clampSummary(str("url")) || "(no url)"}${sentBody()}`;
    case "call_api":
      return `Call API ${str("api") || "(no api)"} with its saved key: ${requestMethod(args)} ${clampSummary(str("path")) || "/"}${sentQuery()}${sentBody()}`;
    case "web_fetch":
      return `Fetch: ${clampSummary(str("url")) || "(no url)"}`;
    case "web_search":
      return `Search the web: ${clampSummary(str("query")) || "(no query)"}`;
    case "browser_navigate":
      return `Open in browser: ${clampSummary(str("url")) || "(no url)"}`;
    case "browser_click":
      return `Browser click: ${clampSummary(str("selector")) || "(no selector)"}`;
    case "browser_fill":
      return `Browser fill ${clampSummary(str("selector")) || "(no selector)"} with: ${clampSummary(str("value"))}`;
    case "clipboard_get":
      return "Read the clipboard";
    case "clipboard_set":
      return `Set the clipboard to: ${clampSummary(str("text"))}`;
    case "open_app":
      return `Open app: ${str("name") || "(unnamed)"}`;
    case "show_notification":
      return `Show notification: ${clampSummary(str("title") || str("body"))}`;
    case "screenshot":
      return str("out_path")
        ? `Take a screenshot and save it to ${str("out_path")}`
        : "Take a screenshot";
    case "cu_screenshot":
      return "Take a screenshot of the desktop";
    case "cu_click":
      return `Click the desktop at ${point("x", "y")}`;
    case "cu_move":
      return `Move the pointer to ${point("x", "y")}`;
    case "cu_drag":
      return `Drag on the desktop from ${point("x1", "y1")} to ${point("x2", "y2")}`;
    case "cu_scroll":
      return "Scroll on the desktop";
    case "cu_type":
      return `Type into the app named below: ${clampSummary(str("text"))}`;
    case "cu_key":
      return `Press keys in the app named below: ${clampSummary(str("keys"))}`;
    case "remember":
      return `Save to memory: ${clampSummary(str("content"))}`;
    case "spawn_subagent":
      return `Start a subagent${str("preset") ? ` (${str("preset")})` : ""}: ${clampSummary(str("prompt"))}`;
    case "create_flow":
      return `Create a Flow: ${clampSummary(str("name")) || "(unnamed)"}`;
    case "task_create":
      return `Run in the background: ${clampSummary(str("command")) || "(empty command)"}`;
    case "task_cancel":
      return `Cancel background task: ${str("id") || "(no id)"}`;
    default: {
      // Every argument is listed in full under the heading.
      const n = Object.keys(args).length;
      const pretty = isMcpToolName(name) ? `MCP tool ${name}` : `Tool ${name}`;
      return `${pretty} (${n} argument${n === 1 ? "" : "s"})`;
    }
  }
}

/* ── Tool execution helpers ── */

/** The argument schema of a built-in tool; null for MCP and unknown tools. */
export function declaredProperties(
  name: string,
): Record<string, unknown> | null {
  if (isMcpToolName(name)) return null;
  const params = REGISTRY_BY_NAME.get(name)?.schema.parameters as
    | { properties?: unknown }
    | undefined;
  const props = params?.properties;
  return props && typeof props === "object"
    ? (props as Record<string, unknown>)
    : null;
}

/**
 * The arguments a call is judged and run with. A built-in tool keeps only the
 * keys its schema declares, each brought to its declared type (tool-args.ts),
 * so a summary, a risk check, the approval window and the handler all read the
 * same values; a value with no faithful form is refused. File text copied from
 * a fenced read is restored to its original bytes. MCP tools keep every key:
 * their server checks them.
 */
export function normalizeToolArgs(
  name: string,
  args: Record<string, unknown>,
): { ok: true; args: Record<string, unknown> } | { ok: false; err: string } {
  let out = args;
  const props = declaredProperties(name);
  if (props) {
    const keys = Object.keys(args);
    const own = (k: string) => Object.prototype.hasOwnProperty.call(props, k);
    if (!keys.every(own)) {
      out = Object.fromEntries(keys.filter(own).map((k) => [k, args[k]]));
    }
    const typed = coerceFields(props, out);
    if (!typed.ok) return { ok: false, err: `${name}: ${typed.err}` };
    out = typed.value;
  }
  // A web address is judged and sent in one spelling.
  if (URL_ARGUMENT_TOOLS.has(name) && typeof out.url === "string") {
    const url = canonicalWebUrl(out.url);
    if (url !== out.url) out = { ...out, url };
  }
  return { ok: true, args: restoreCopiedText(name, out) };
}

/** `parseArgs` followed by `normalizeToolArgs`. */
export function parseToolArgs(
  name: string,
  raw: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; err: string } {
  const p = parseArgs(raw);
  return p.ok ? normalizeToolArgs(name, p.args) : p;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseArgs(
  raw: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; err: string } {
  if (typeof raw === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return { ok: false, err: `Could not parse tool arguments as JSON: ${e}` };
    }
    // Reject arrays/null/numbers/strings/booleans — only a JSON object is a
    // valid tool-call argument record. An array slipping through as
    // `Record<string, unknown>` would let `args.path` be e.g. element "0",
    // which is meaningless and unsafe.
    if (!isPlainObject(parsed)) {
      return {
        ok: false,
        err: "Tool arguments must be a JSON object, not array/null/scalar.",
      };
    }
    return { ok: true, args: parsed };
  }
  if (isPlainObject(raw)) {
    return { ok: true, args: raw };
  }
  if (raw == null) {
    return { ok: true, args: {} };
  }
  return {
    ok: false,
    err: "Tool arguments must be a JSON object, not array/null/scalar.",
  };
}

export function formatToolError(raw: unknown): string {
  const s = String((raw as { message?: string })?.message ?? raw);
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === "object") {
      // Native Froglips shape: top-level {ok:false, kind, message}.
      if (
        typeof parsed.kind === "string" &&
        typeof parsed.message === "string"
      ) {
        return JSON.stringify({
          ok: false,
          kind: parsed.kind,
          message: parsed.message,
        });
      }
      // Audit M13 (2026-05-27): also recognise the common upstream shapes
      // so MCP servers / Ollama / MLX errors carry context instead of
      // collapsing to kind:"unknown". Priority order:
      //   1. {error: {message}}      — Ollama, OpenAI-ish
      //   2. {error: "..."}          — older Ollama
      //   3. {detail: "..."}         — FastAPI / MLX
      //   4. {status: "..."}         — generic
      const err = parsed.error;
      if (err && typeof err === "object" && typeof err.message === "string") {
        return JSON.stringify({
          ok: false,
          kind: typeof err.code === "string" ? err.code : "upstream_error",
          message: err.message,
        });
      }
      if (typeof err === "string" && err.length > 0) {
        return JSON.stringify({
          ok: false,
          kind: "upstream_error",
          message: err,
        });
      }
      if (typeof parsed.detail === "string" && parsed.detail.length > 0) {
        return JSON.stringify({
          ok: false,
          kind: "upstream_detail",
          message: parsed.detail,
        });
      }
      if (typeof parsed.status === "string" && parsed.status.length > 0) {
        return JSON.stringify({
          ok: false,
          kind: "upstream_status",
          message: parsed.status,
        });
      }
    }
  } catch {
    /* fallthrough */
  }
  return JSON.stringify({ ok: false, kind: "unknown", message: s });
}

export function toolCallSig(tc: ToolCall): string {
  const name = tc.function?.name ?? "";
  const args = tc.function?.arguments;
  const argStr = typeof args === "string" ? args : JSON.stringify(args ?? {});
  return `${name}::${argStr}`;
}

/**
 * Cheap heuristic: does a shell command look like it's writing a file via the
 * shell rather than using write_file/write_files/edit_file? Matches three
 * shapes:
 *   • a heredoc whose body is redirected to a file  (`cat > f << EOF`)
 *   • plain output redirection to a path            (`echo x > f`, `… >> f`)
 *   • `tee` writing to a file                       (`… | tee f`)
 *
 * Deliberately tolerant of the common NON-write redirections so we don't nag:
 *   • fd-dup like `2>&1`, `1>&2`, `&>`              (no real file target)
 *   • discards to `/dev/null` / `/dev/stdout` / etc.
 * Used only to APPEND a steering note — never to block the command.
 */
export function looksLikeShellFileWrite(command: string): boolean {
  const cmd = String(command ?? "");
  if (!cmd.trim()) return false;
  // `tee` (with or without -a) writing somewhere.
  if (/(^|[|;&]|\s)tee\b/.test(cmd)) return true;
  // Heredoc feeding a redirect: `<<EOF` / `<<-'EOF'` / `<< "EOF"` paired with
  // a `>`/`>>` somewhere on the command. The heredoc body itself is what blows
  // past the shell length cap, so this is the canonical pattern to catch.
  if (/<<-?\s*['"]?\w+/.test(cmd) && />>?/.test(cmd)) return true;
  // Strip the redirections we explicitly DON'T care about, then see whether a
  // real `>`/`>>` to a path survives. Removing `2>&1`, `&>`, `1>&2`, and any
  // `>`/`>>` aimed at /dev/null|stdout|stderr|fd avoids the false positives.
  const cleaned = cmd
    .replace(/\d*>&\d*/g, " ") // fd-dup: 2>&1, 1>&2, >&2
    .replace(/&>>?/g, " ") // bash &> / &>>
    .replace(/\d*>>?\s*\/dev\/\S+/g, " ") // > /dev/null, 2>> /dev/stderr
    .replace(/\d*>>?\s*&\d+/g, " "); // > &1 style
  // A surviving `>` or `>>` (optionally fd-prefixed) followed by a token that
  // isn't another redirection means an actual file target.
  return /\d*>>?\s*[^|;&<>\s]/.test(cleaned);
}

/**
 * Dispatch helper for the `search_project_knowledge` agent tool. Exposed so
 * tests can stub it independently of `api.ragSearch`.
 */
export async function agentRagSearch(
  corpus: string,
  query: string,
  topK?: number,
): Promise<unknown[]> {
  const hits = await api.ragSearch(corpus, query, topK);
  return hits;
}

/**
 * Active-shell tracking. The previous design used a module-level singleton,
 * which races when a parent loop and a subagent loop both have a `run_shell`
 * in flight: the second call overwrites the singleton, the first's `finally`
 * sees a non-matching id and skips clearing, and `cancelActiveShell()` then
 * cancels whichever happened to be current rather than the caller's own
 * shell. We key by a stable per-loop identifier instead — the caller's
 * `AbortSignal`. Each agent loop owns its own `signal`, so two concurrent
 * shells from different loops land in different map entries. A WeakMap
 * means we don't leak entries for completed loops whose signals were GC'd.
 */
const activeShellByKey = new WeakMap<object, string>();
// Fallback "key" for callers (older tests, non-loop entry points) that
// don't supply one. Code review H3: the previous module-level singleton
// could collide between concurrent unkeyed callers (e.g. tests spawning
// nested runs); we now hand each caller a synthetic-per-mintActiveShell
// key the first time they call without one, persisted via this Symbol
// keyspace so a cancel from the same caller still finds the entry. The
// Map is bounded — `clear` drops the key on shell completion.
const fallbackKeyMap = new Map<symbol, string>();
const SYNTHETIC_FALLBACK_KEY: unique symbol = Symbol(
  "dispatch.fallbackShellKey",
);
type FallbackKey = typeof SYNTHETIC_FALLBACK_KEY;
function fallbackKeyOrSynthetic(
  key: ShellTrackKey | null | undefined,
): object | FallbackKey {
  return key ?? SYNTHETIC_FALLBACK_KEY;
}

/** Stable key for the active-shell map. Use the AbortSignal when available. */
export type ShellTrackKey = object;

export function setActiveShell(key: ShellTrackKey | null, opId: string): void {
  const k = fallbackKeyOrSynthetic(key);
  if (k === SYNTHETIC_FALLBACK_KEY) {
    fallbackKeyMap.set(SYNTHETIC_FALLBACK_KEY, opId);
  } else {
    activeShellByKey.set(k as object, opId);
  }
}

export function clearActiveShell(
  key: ShellTrackKey | null,
  opId: string,
): void {
  const k = fallbackKeyOrSynthetic(key);
  if (k === SYNTHETIC_FALLBACK_KEY) {
    if (fallbackKeyMap.get(SYNTHETIC_FALLBACK_KEY) === opId) {
      fallbackKeyMap.delete(SYNTHETIC_FALLBACK_KEY);
    }
    return;
  }
  if (activeShellByKey.get(k as object) === opId)
    activeShellByKey.delete(k as object);
}

/**
 * Cancel the active shell associated with `key`. With no key, falls back
 * to the unkeyed entry. Returns true iff a cancel was dispatched.
 */
export function cancelActiveShell(key?: ShellTrackKey | null): boolean {
  let id: string | null = null;
  const k = fallbackKeyOrSynthetic(key);
  if (k === SYNTHETIC_FALLBACK_KEY) {
    id = fallbackKeyMap.get(SYNTHETIC_FALLBACK_KEY) ?? null;
    if (id) fallbackKeyMap.delete(SYNTHETIC_FALLBACK_KEY);
  } else {
    id = activeShellByKey.get(k as object) ?? null;
    if (id) activeShellByKey.delete(k as object);
  }
  if (!id) return false;
  const captured = id;
  api.agentCancelShell(captured).catch((err) =>
    logDiag({
      level: "warn",
      source: "agent-loop",
      message: `cancelActiveShell: agent_cancel_shell failed for opId ${captured}`,
      detail: redactDiagDetail(err),
    }),
  );
  return true;
}

/* ── Audit helpers ── */

/**
 * Bound on the args payload we persist for the audit log. Bulky write fields
 * (`content`, `old_string`, `new_string`) are truncated client-side so the
 * DB never holds whole-file write blobs.
 */
const ARG_TRUNCATE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  write_file: ["content"],
  edit_file: ["old_string", "new_string"],
  multi_edit: [], // each edit's old_string/new_string handled below
};

function truncateString(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}...`;
}

/**
 * Mask what the local patterns (`looksLikeSecret`) find, per whitespace
 * token, or the whole value when a match spans tokens (`password = hunter2`, a
 * private key block whose body the shared rules would leave). The shared
 * manifest rules run on top of this in {@link redactSecrets}.
 */
function maskLocalPatterns(s: string): string {
  if (!s || !looksLikeSecret(s)) return s;
  const scrubbed = s
    .split(/(\s+)/)
    .map((tok) => (tok.trim() && looksLikeSecret(tok) ? SECRET_MASK : tok))
    .join("");
  return looksLikeSecret(scrubbed) ? SECRET_MASK : scrubbed;
}

/**
 * Mask credentials in a string before it is persisted or logged. The audit DB
 * must never hold raw credentials (a `run_shell` command may carry
 * `export AWS_SECRET_ACCESS_KEY=...`, an http_request header a bearer token).
 * Uses the app-wide rules in secret-redact.ts (the shared manifest, the same
 * set the Rust redactor applies when the row is stored), plus the local
 * patterns above.
 */
function redactSecrets(s: string): string {
  if (!s) return s;
  return redactSecretText(maskLocalPatterns(s));
}

/** Local-pattern pass over every string in an args value. Depth-capped:
 *  tool args come from JSON and can't be cyclic, but a future caller (an MCP
 *  server result, a non-JSON path) could pass something with cycles or
 *  absurd depth. 32 levels is well past anything a tool surface produces. */
const REDACT_MAX_DEPTH = 32;
function maskLocalDeep(v: unknown, depth = 0): unknown {
  if (depth > REDACT_MAX_DEPTH) return SECRET_MASK;
  if (typeof v === "string") return maskLocalPatterns(v);
  if (Array.isArray(v)) return v.map((x) => maskLocalDeep(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, vv] of Object.entries(v as Record<string, unknown>)) {
      out[k] = maskLocalDeep(vv, depth + 1);
    }
    return out;
  }
  return v;
}

/** Deep copy of an args value with credentials masked: secret-named fields,
 *  `env` values and credential shapes (`redactSecretValue`, the app-wide
 *  rules), plus the local patterns. */
function redactValue(v: unknown): unknown {
  return redactSecretValue(maskLocalDeep(v));
}

export function redactArgsForAudit(
  name: string,
  args: Record<string, unknown>,
): string {
  // Every call is walked: a secret-named field (`{"api_key": "x"}`) or an
  // `env` map is masked whatever its value looks like, so no whole-blob
  // pattern test can tell in advance that nothing needs masking. Secret
  // redaction runs first, then bulky-field truncation on top.
  const copy = redactValue({ ...args }) as Record<string, unknown>;
  const fields = ownValue(ARG_TRUNCATE_FIELDS, name) ?? [];
  for (const f of fields) {
    const v = copy[f];
    if (typeof v === "string") copy[f] = truncateString(v, 256);
  }
  // multi_edit has an `edits` array with old_string/new_string in each.
  if (name === "multi_edit" && Array.isArray(copy.edits)) {
    copy.edits = (copy.edits as Array<Record<string, unknown>>).map((e) => {
      const out: Record<string, unknown> = { ...e };
      if (typeof out.old_string === "string")
        out.old_string = truncateString(out.old_string, 256);
      if (typeof out.new_string === "string")
        out.new_string = truncateString(out.new_string, 256);
      return out;
    });
  }
  try {
    return JSON.stringify(copy);
  } catch {
    return "{}";
  }
}

export interface AuditInput {
  toolName: string;
  args: Record<string, unknown>;
  resultBody: string;
  durationMs: number;
  approval: AuditApproval;
  outcome: AuditOutcome;
  errorKind?: string | null;
  conversationId?: number | string | null;
  /** Set by the workflow runner when this dispatch happened inside a run.
   * Persisted to the audit row so the workflow UI can show "rows produced
   * by this run" and the per-chat view can hide workflow noise. */
  workflowRunId?: number | null;
}

/**
 * Best-effort audit write — never throws. Errors are logged to console so the
 * agent loop is unaffected by an audit failure (db locked, disk full, etc.).
 */
export function recordAuditSafe(input: AuditInput): void {
  try {
    void api
      .agentAuditRecord({
        tool_name: input.toolName,
        // A sensitive ask_user answer repeated in the arguments is masked too.
        args_json: redactArgsForAudit(input.toolName, maskAllHeld(input.args)),
        result_body: input.resultBody,
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        approval: input.approval,
        outcome: input.outcome,
        error_kind: input.errorKind ?? null,
        conversation_id:
          input.conversationId == null ? null : String(input.conversationId),
        workflow_run_id: input.workflowRunId ?? null,
      })
      .catch((e) => {
        // The WKWebView console is not user-accessible; route audit
        // failures through the in-app diagnostic ring buffer so the
        // DiagnosticsPanel surfaces the gap.
        logDiag({
          level: "warn",
          source: "audit",
          message: `agent_audit_record failed for ${input.toolName}`,
          detail: redactDiagDetail(e),
        });
      });
  } catch (e) {
    logDiag({
      level: "warn",
      source: "audit",
      message: `agent_audit_record sync error for ${input.toolName}`,
      detail: redactDiagDetail(e),
    });
  }
}

/**
 * Strip secret-looking substrings from a `logDiag` detail value before it
 * lands in the (potentially user-visible) diagnostics ring. Strings are
 * passed through `redactSecrets`; Error instances have their `message`
 * scrubbed; objects are recursively redacted. Non-redactable values are
 * passed through unchanged.
 */
export function redactDiagDetail(detail: unknown): unknown {
  if (typeof detail === "string") return redactSecrets(detail);
  if (detail instanceof Error) {
    return { name: detail.name, message: redactSecrets(detail.message) };
  }
  if (detail && typeof detail === "object") {
    return redactValue(detail);
  }
  return detail;
}

export interface ExecuteToolOptions {
  /** When true, side-effectful tools short-circuit and return a dry-run payload. */
  dryRun?: boolean;
  /**
   * Run-scoped abort signal. Tools that can actively cancel their backend
   * work (long-running tools with a backend cancel op) listen to this so a
   * user Stop terminates the in-flight operation instead of waiting out the
   * tool's own timeout. The agent loop also races every tool against this
   * signal (see `abortableToolResult` in runner.ts) so the loop itself stops
   * blocking promptly even for tools without backend cancellation. Without a
   * Stop, a call is bounded by `TOOL_CALL_CEILING_MS`.
   */
  signal?: AbortSignal | null;
  /**
   * Per-loop key used to track active shell op ids so `cancelActiveShell` can
   * target this loop's shell call without races against a sibling loop
   * (parent + subagent). Typically the loop's `AbortSignal`. Absent → falls
   * back to a module-level singleton (legacy behaviour, used by tests).
   */
  shellTrackKey?: ShellTrackKey | null;
  /**
   * True only when a person approved this exact call in the approval dialog
   * (not a remembered, routine, trusted-run or unattended approval).
   */
  personApproved?: boolean;
  /**
   * Active conversation id, forwarded to tools that need to tag their persisted
   * output back to a chat. `null`/absent = cross-conversation / global scope.
   */
  conversationId?: number | null;
  /**
   * Workspace root for the active run. Forwarded to the memory tools so
   * `remember`/`recall` can scope to the current project. `null`/absent =
   * global scope only.
   */
  workspaceRoot?: string | null;
  /**
   * Parent workflow_runs.id when this dispatch is happening inside a workflow
   * card's agent loop. Threaded into audit-marker rows (skill_invocation_*)
   * so the bracket pair correlates back to the run. Null/absent for
   * interactive chat turns. Audit L-A2 (2026-05-28).
   */
  workflowRunId?: number | null;
  /**
   * What the run may call. Checked here as well as by the runner, so a tool
   * reached any other way obeys the same limits. Absent = a call outside any
   * run: no lists, desktop control off.
   */
  permissions?: ToolPermissions;
  /** The run's rule for contacting hosts the user did not name. */
  egress?: EgressGuard;
  /** Who started the run; shown with the questions it asks. */
  origin?: RunOrigin;
  /** Backend and model of the run, so tools that return private context
   *  (memories, document excerpts) can apply the cloud-sharing switches. */
  backend?: string | null;
  model?: string | null;
  /** For desktop input: where the approval said it lands. Typing and keys
   *  are refused without the app it named. */
  computerUse?: ComputerUseTarget;
  /** For `agent_undo`: the entry the approval named; nothing else is
   *  reverted. */
  undo?: UndoTarget;
}

/** Result of a call made after its run was stopped: it did not run. */
function stoppedRunResult(name: string): string {
  return JSON.stringify({
    ok: false,
    kind: "aborted",
    message: `The run was stopped, so ${name} did not run.`,
  });
}

export async function executeTool(
  name: string,
  rawArgs: Record<string, unknown>,
  options: ExecuteToolOptions = {},
): Promise<string> {
  // No call starts once its run was stopped.
  if (options.signal?.aborted) return stoppedRunResult(name);
  const permitted = checkToolPermission(
    options.permissions ?? DEFAULT_PERMISSIONS,
    name,
  );
  if (!permitted.ok) {
    return JSON.stringify({
      ok: false,
      kind: permitted.kind,
      message: permitted.message,
    });
  }
  // Every later step (dry run, egress, handler) reads the normalized values.
  const normalized = normalizeToolArgs(name, rawArgs);
  if (!normalized.ok) {
    return JSON.stringify({ ok: false, kind: "bad_args", message: normalized.err });
  }
  const args = normalized.args;
  // Dry-run mode (sec audit round 3/4): DEFAULT-DENY execution.
  //   1. Tools with a rich preview (diffs, would_run) → structured preview.
  //   2. Explicit read-only tools → fall through and actually execute.
  //   3. EVERYTHING ELSE (writes, deletes, RCE, DB persistence, screenshots,
  //      notifications, all MCP tools, and any unknown/future tool) → suppress.
  // Keying on the read-only ALLOWLIST (not a dangerous-tool denylist) is what
  // makes this safe: previously dry-run only suppressed an 8-tool denylist, so
  // run_code/task_create (full RCE) plus format_code/screenshot/remember/
  // workflow_set/task_cancel executed for real while the UI said
  // "side-effects suppressed". A new side-effectful tool is now suppressed
  // automatically until it is consciously declared read-only.
  if (options.dryRun) {
    if (DRY_RUN_TOOLS.has(name)) {
      return dryRunExecute(name, args);
    }
    if (!DRY_RUN_READ_ONLY.has(name)) {
      return JSON.stringify({
        ok: true,
        dry_run: true,
        would_call: name,
        suppressed: true,
      });
    }
    // read-only → continue to the normal dispatch below.
  }
  // NOTE: do NOT redact `args` here. Earlier a live-path redactor ran on
  // `args` before dispatch, but that mutated the values forwarded to Rust IPC —
  // a `grep "api_key=" ./src` shell command became `grep "[REDACTED]" …`,
  // and `write_file` content carrying a config template got its body
  // replaced with `[REDACTED]`. Live secret hygiene belongs on the LOG
  // path: `redactArgsForAudit` runs on the audit-DB row, and `redactDiagDetail`
  // runs on diag warn/error payloads. The args going to execution stay raw.
  if (options.egress) {
    const sent = await options.egress.authorize(name, args);
    if (!sent.ok) {
      return JSON.stringify({ ok: false, kind: sent.kind, message: sent.message });
    }
    // The run may have been stopped while a person was being asked.
    if (options.signal?.aborted) return stoppedRunResult(name);
  }
  try {
    // The ceiling starts here, after any question the egress guard asked the
    // user, so time a person takes to answer never counts against the tool.
    return await withToolCeiling(
      name,
      runTool(name, args, options),
    );
  } finally {
    // Failures count too: error text can quote what was read.
    options.egress?.noteResult(name);
  }
}

/**
 * Longest one tool call may run before the run moves on without it. Set above
 * every native limit (shell commands, code and questions to the user stop at
 * 10 minutes; MCP and web calls sooner), so it only fires when a reply never
 * arrives, for example a lost IPC response. Without it the run would wait
 * until the user pressed Stop.
 */
export const TOOL_CALL_CEILING_MS = 15 * 60_000;

/** Tools exempt from the ceiling: a saved-skill replay runs its steps back
 *  through `executeTool`, and each step gets its own ceiling there. */
const UNCAPPED_TOOLS: ReadonlySet<string> = new Set(["workflow_invoke_skill"]);

/** Failed tool result returned when a call passes {@link TOOL_CALL_CEILING_MS}. */
export function toolTimeoutResult(name: string): string {
  const minutes = Math.round(TOOL_CALL_CEILING_MS / 60_000);
  return JSON.stringify({
    ok: false,
    kind: "timeout",
    message:
      `${name} did not finish within ${minutes} minutes, so the run continued without its result. ` +
      "It may still be finishing in the background: check its effect before you try it again.",
  });
}

/** Resolve with a `timeout` result when `p` has not settled within the
 *  ceiling. A result or error that arrives first passes through unchanged. */
function withToolCeiling(name: string, p: Promise<string>): Promise<string> {
  if (UNCAPPED_TOOLS.has(name)) return p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ceiling = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(toolTimeoutResult(name)), TOOL_CALL_CEILING_MS);
  });
  // `race` subscribes to `p`, so a rejection after the ceiling is handled.
  return Promise.race([p, ceiling]).finally(() => clearTimeout(timer));
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  options: ExecuteToolOptions,
): Promise<string> {
  // MCP-routed tools: names prefixed `mcp__server__tool`.
  if (isMcpToolName(name)) {
    return dispatchMcpTool(name, args);
  }
  // Registry-driven dispatch. The per-tool arm bodies live VERBATIM in each
  // descriptor's `handler.run` (tool-registry.ts). Tools with handler.kind ===
  // "runner-special" (spawn_subagent / await_subagents / list_subagents) are
  // handled in runner.ts BEFORE executeTool is reached; if one ever falls
  // through to here, treat it exactly like an unknown tool (the prior switch
  // had no case for them — they hit `default`).
  const descriptor = REGISTRY_BY_NAME.get(name);
  if (
    !descriptor ||
    descriptor.handler.kind === "runner-special" ||
    !descriptor.handler.run
  ) {
    return JSON.stringify({
      ok: false,
      kind: "unknown_tool",
      message: `Unknown tool: ${name}`,
    });
  }
  return descriptor.handler.run(args, options);
}

// ── Read-only tool registry + cache ────────────────────────────────────────
//
// `READ_ONLY_TOOLS` is the set of tool names whose execution has no side
// effects on the workspace or process state. The runner uses it for two
// optimizations:
//
//   1. **Per-run result cache.** Duplicate read-only calls in the same agent
//      run (same name + same args hash) return the cached result instead of
//      re-invoking the IPC. The cache is invalidated as soon as any tool
//      OUTSIDE this set runs successfully — the assumption is that any
//      non-read-only tool may have changed filesystem / process / network
//      state in ways the cached read would miss.
//
//   2. **Parallel execution (wired — opt #1, 2026-06-12).** When an assistant
//      turn issues multiple tool calls AND every one is in this set (minus
//      `load_claude_skill`, which mutates the run's allowlist), the runner
//      prefetches them concurrently with a bounded pool and the serial loop
//      consumes the prefetched results in order — preserving result ordering,
//      caching, stall + audit book-keeping. Mixed batches and cloud routes
//      stay strictly sequential. See `runner.ts` (PARALLEL_READ_CAP).
//
// Anything mutating, anything network-side-effectful, anything that depends
// on real-time state (clipboard, screenshots), or anything that requires
// user approval is EXCLUDED. When in doubt, leave it out — false negatives
// just mean missing an optimization; false positives are correctness bugs.
//
// DERIVED from `descriptor.cacheableRead` — set EXPLICITLY per tool in
// tool-registry.ts (NOT inferred from sideEffect). The notable exclusions
// (list_processes / list_undo / recall_memory / search_project_knowledge are
// reads but NON-cacheable: they reflect real-time state a cache invalidator
// wouldn't catch) carry their rationale on the descriptor flag. Pinned by the
// registry-consistency test against the original literal.
export const READ_ONLY_TOOLS: ReadonlySet<string> = lazyDerivedSet(() =>
  TOOL_REGISTRY.filter((d) => d.cacheableRead).map((d) => d.name),
);

export function isReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOLS.has(name);
}
