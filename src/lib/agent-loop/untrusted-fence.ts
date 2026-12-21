/* ── Untrusted-data fencing ────────────────────────────────────────────────
 *
 * The one place that decides how text the user did not write reaches a model:
 *   - tool results and files dropped or picked into a message (fenced on the
 *     wire, see `WireMessages`),
 *   - subagent answers, Flow card hand-offs and remote chat messages
 *     (`fenceUntrustedData`),
 *   - third-party one-liners such as MCP and skill descriptions
 *     (`sanitizePromptLine`).
 *
 * Every fence carries a random id, so text inside it cannot guess the closing
 * tag. Chat-template role tokens are matched from one catalogue
 * (`security-manifest.json`, shared with the native scanner) with invisible
 * characters allowed between their letters, and every rewrite here is stable:
 * running it twice gives the same text as running it once.
 */

import securityManifest from "../../../src-tauri/security-manifest.json";

/** Characters that draw nothing or reorder text: zero-width, bidi controls,
 *  invisible fillers, variation selectors and Unicode tag characters. */
export const INVISIBLE_CLASS =
  "\\u00AD\\u034F\\u061C\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F" +
  "\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\u3164\\uFE00-\\uFE0F" +
  "\\uFEFF\\uFFA0\\u{E0000}-\\u{E007F}\\u{E0100}-\\u{E01EF}";

/** Control characters other than tab and newline, plus the Unicode line and
 *  paragraph separators. */
export const CONTROL_CLASS =
  "\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u2028\\u2029";

const INV = `[${INVISIBLE_CLASS}]*`;
const INVISIBLE_RE = new RegExp(`[${INVISIBLE_CLASS}]`, "gu");
const INVISIBLE_1 = new RegExp(`[${INVISIBLE_CLASS}]`, "u");
const HIDDEN_1 = new RegExp(`[${INVISIBLE_CLASS}${CONTROL_CLASS}]`, "u");
const CONTROL_G = new RegExp(`[${CONTROL_CLASS}]`, "gu");

/** Inserted after the first character of a role token or fence tag so it can
 *  no longer act as one. Removed again by `restoreNeutralized`. */
const BREAKER = "\u200B";

function escapeRe(c: string): string {
  return c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** A literal whose characters may be separated by invisible characters. */
function tolerant(literal: string): string {
  return [...literal].map(escapeRe).join(INV);
}

/** Tokenizer-special role-framing sequences, from the shared catalogue. Local
 *  backends (llama.cpp, MLX, Ollama) can turn them into real turn boundaries
 *  when they appear in message text. */
export const ROLE_FRAMING_TOKENS: readonly string[] =
  securityManifest.injectionRoleTokens.tokens.map((t) => t.token);

const ROLE_TOKEN_SOURCE = [...ROLE_FRAMING_TOKENS]
  .sort((a, b) => b.length - a.length)
  .map(tolerant)
  .join("|");

/** Any role token, case-insensitive, with invisible characters between letters.
 *  Global instances are only used with `replace`, which resets `lastIndex`. */
const ROLE_TOKEN_G = new RegExp(ROLE_TOKEN_SOURCE, "giu");
const ROLE_TOKEN_1 = new RegExp(ROLE_TOKEN_SOURCE, "iu");

/** The start of an `<untrusted-data …>` or `</untrusted-data …>` tag. */
const FENCE_OPEN_SOURCE = `<${INV}\\s*(?:\\/${INV}\\s*)?${tolerant("untrusted-data")}(?![\\p{L}\\p{N}_])`;
const FENCE_OPEN_G = new RegExp(FENCE_OPEN_SOURCE, "giu");
const FENCE_OPEN_1 = new RegExp(FENCE_OPEN_SOURCE, "iu");

/** A whole fence tag. A tag missing its `>` ends at the line break. */
const FENCE_TAG_G = new RegExp(`${FENCE_OPEN_SOURCE}[^>\\n]{0,256}>?`, "giu");

/** The native scanner's DATA markers, written with hidden characters or as
 *  dashed identifiers. The plain forms are handled by the scanner itself. */
const SMUGGLED_MARKER_RE = new RegExp(
  `-*\\s*(?:${tolerant("BEGIN")}|${tolerant("END")})[\\s_${INVISIBLE_CLASS}]+${tolerant("UNTRUSTED")}[\\s_${INVISIBLE_CLASS}]+${tolerant("CONTENT")}\\s*-*`,
  "giu",
);

function canonical(match: string): string {
  return match.replace(INVISIBLE_RE, "");
}

/** Insert the breaker after the first character of a match. */
function broken(match: string): string {
  const plain = [...canonical(match)];
  return plain[0] + BREAKER + plain.slice(1).join("");
}

/**
 * Remove `<untrusted-data>` tags until none are left, so nested or split tags
 * cannot reassemble into a live one.
 */
export function stripFenceTags(text: string): string {
  let out = text;
  for (let pass = 0; pass < 64; pass++) {
    const next = out.replace(FENCE_TAG_G, "");
    if (next === out) return out;
    out = next;
  }
  // Pathological nesting: break whatever is left instead of looping on.
  return out.replace(FENCE_OPEN_G, broken);
}

/**
 * Remove fence tags and replace role tokens with a visible marker. Used for
 * model-written text handed to another model, where nothing needs to match the
 * original byte for byte.
 */
export function stripRoleFraming(text: string): string {
  return stripFenceTags(text).replace(ROLE_TOKEN_G, "[stripped-role-token]");
}

/**
 * Make role tokens inert while keeping the text readable: each gets an
 * invisible breaker after its first character, and so do fence tags when
 * `fenceTags` is set. File edits can still match the original
 * (`restoreNeutralized`).
 */
export function neutralizeRoleTokens(
  text: string,
  { fenceTags = true }: { fenceTags?: boolean } = {},
): string {
  const out = text.replace(ROLE_TOKEN_G, broken);
  return fenceTags ? out.replace(FENCE_OPEN_G, broken) : out;
}

/** Undo `neutralizeRoleTokens` inside text a model copied from a tool result. */
export function restoreNeutralized(text: string): string {
  if (!text.includes(BREAKER)) return text;
  return text.replace(ROLE_TOKEN_G, canonical).replace(FENCE_OPEN_G, canonical);
}

/** Defang hidden-character or identifier-style copies of the scanner markers. */
function neutralizeSmuggledMarkers(text: string): string {
  return text.replace(SMUGGLED_MARKER_RE, (m) =>
    INVISIBLE_1.test(m) ||
    (/_/.test(m) && /^-{2,}|-{2,}$/.test(m.trim()))
      ? "[neutralized fence marker]"
      : m,
  );
}

/** Remove invisible, bidi and control characters; line breaks and tabs stay. */
export function stripHiddenChars(text: string): string {
  return text.replace(INVISIBLE_RE, "").replace(CONTROL_G, "");
}

/** How many characters {@link stripHiddenChars} removes, not counting the
 *  carriage return of a CRLF line break. */
export function countHiddenChars(text: string): number {
  const lf = text.replace(/\r\n/g, "\n");
  return [...lf].length - [...stripHiddenChars(lf)].length;
}

/** A fresh, unguessable fence id. */
export function newFenceId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function cleanSource(source: string): string {
  return source.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 80);
}

function fence(body: string, source: string, id: string): string {
  return `<untrusted-data id="${id}" source="${cleanSource(source)}">\n${body}\n</untrusted-data id="${id}">`;
}

/**
 * Wrap model-written or remote text in a fence after stripping role framing.
 * The caller supplies the `source` label; any preamble is the caller's concern.
 */
export function fenceUntrustedData(
  text: string,
  source: string,
  id: string = newFenceId(),
): string {
  return fence(stripRoleFraming(text), source, id);
}

/** Content kept byte for byte apart from inert tokens, inside a fence. */
function fenceContent(body: string, source: string, id: string): string {
  return fence(
    neutralizeSmuggledMarkers(neutralizeRoleTokens(body, { fenceTags: true })),
    source,
    id,
  );
}

/** One tool result as the model receives it: inert tokens, inside a fence. */
export function fenceToolOutput(tool: string, body: string, id: string): string {
  return fenceContent(body, `tool:${tool}`, id);
}

/** A file the user dropped or picked into a message, as the model receives
 *  it: inert tokens, inside a fence. */
export function fenceAttachedFile(body: string, id: string): string {
  return fenceContent(body, "attached-file", id);
}

/**
 * Flatten third-party text to one plain line for a prompt: no control,
 * invisible or bidi characters, no line breaks, no role tokens or fence tags,
 * at most `max` characters.
 */
export function sanitizePromptLine(text: string, max: number): string {
  const flat = stripRoleFraming(
    String(text ?? "")
      .replace(INVISIBLE_RE, "")
      .replace(CONTROL_G, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${[...flat].slice(0, max).join("")}…` : flat;
}

/** True when `text` holds a role token, a fence tag, or a hidden character. */
export function hasHiddenFraming(text: string): boolean {
  return (
    ROLE_TOKEN_1.test(text) ||
    FENCE_OPEN_1.test(text) ||
    HIDDEN_1.test(text)
  );
}
