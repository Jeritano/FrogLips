/*
 * Credential redaction for text the renderer keeps or lets the user copy
 * (frontend diagnostics, audit args, memory candidates). Patterns come from
 * the shared security manifest (`secretPatterns`), the same source the Rust
 * redactor (src-tauri/src/redact.rs) compiles.
 */
// Named import through its own module id: this file sits in every window's
// boot graph (diagnostics), so only `secretPatterns` is bundled here instead
// of the whole manifest (protected paths etc. stay in the lazy chunks that
// use them). Same JSON file, same values.
import { secretPatterns } from "../../src-tauri/security-manifest.json?secret-patterns";

/** What a masked value is replaced with (same as `MASK` in redact.rs). */
export const SECRET_MASK = "<redacted>";
const MASK = SECRET_MASK;

const sp = secretPatterns;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const WORDS = sp.secretNameWords.map((w) => w.toLowerCase());
const EXEMPT = sp.nameExemptSuffixes.map((w) => w.toLowerCase());
const EXEMPT_WORDS = new Set(
  (sp.nameExemptWords ?? []).map((w: string) => w.toLowerCase()),
);
const WORD_ALT = WORDS.map(escapeRe).join("|");
const PREFIX_ALT = sp.tokenPrefixes.map(escapeRe).join("|");
const BODY = Math.max(1, sp.minTokenBody);

const PREFIX_TOKEN = new RegExp(
  `(^|[^A-Za-z0-9_])((?:${PREFIX_ALT})[A-Za-z0-9_.+/=-]{${BODY},})`,
  "g",
);
const SHAPES = sp.tokenShapes.map((s) => new RegExp(s, "g"));
const URL_RE = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'<>`]+/gi;
const AUTH_SCHEME = /\b(bearer|basic|digest)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const AUTH_HEADER =
  /(\b(?:proxy-)?authorization)([ \t]*:[ \t]*)(?:([A-Za-z][A-Za-z-]{1,19})[ \t]+)?([^\s"',;]+)/gi;
const FLAG_VALUE = new RegExp(
  `((?:^|\\s)--?[a-z0-9_-]*(?:${WORD_ALT})[a-z0-9_-]*)(\\s+)("[^"]*"|'[^']*'|[^\\s"'-][^\\s"']*)`,
  "gi",
);
const NAME_VALUE = new RegExp(
  `(["']?[a-z0-9_.-]*(?:${WORD_ALT})[a-z0-9_.-]*["']?)(\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s"',;&)\\]}]+)`,
  "gi",
);
const TELEGRAM_SEGMENT = /^bot[0-9]{6,12}:[A-Za-z0-9_-]{30,}$/;

/** Lower-cased words of a name, split at non-alphanumerics and camelCase. */
function nameWords(name: string): string[] {
  const out: string[] = [];
  let cur = "";
  let prevLower = false;
  for (const ch of name) {
    if (!/[A-Za-z0-9]/.test(ch)) {
      if (cur) out.push(cur);
      cur = "";
      prevLower = false;
      continue;
    }
    if (/[A-Z]/.test(ch) && prevLower && cur) {
      out.push(cur);
      cur = "";
    }
    cur += ch.toLowerCase();
    prevLower = /[a-z0-9]/.test(ch);
  }
  if (cur) out.push(cur);
  return out;
}

/** One name word is secret when it contains a listed word (apikey,
 *  password1, passwordconfirm, tokenvalue), unless the word, without trailing
 *  digits or a plural s, is one of the exempt ordinary words. */
function wordIsSecret(word: string): boolean {
  const base = word.replace(/[0-9]+$/, "");
  if (!base || EXEMPT_WORDS.has(base)) return false;
  if (base.endsWith("s") && EXEMPT_WORDS.has(base.slice(0, -1))) return false;
  return WORDS.some((w) => base.includes(w));
}

/** Whether a key, header, flag or query name marks its value as secret.
 *  Names are compared word by word: `tokenizer` or `author` are not. */
export function nameIsSecret(name: string): boolean {
  const trimmed = name.replace(/^[\s"'-]+|[\s"'-]+$/g, "");
  const l = trimmed.toLowerCase();
  if (!l || EXEMPT.some((s) => l.endsWith(s))) return false;
  if (l === "pat" || l.endsWith("-pat") || l.endsWith("_pat")) return true;
  return nameWords(trimmed).some(wordIsSecret);
}

/** Whether `val` reads as an ordinary word rather than encoded data: letters
 *  only, either all capitals or capitalised word parts (JavaScript, iPhone). */
function isWordShaped(val: string): boolean {
  if (!/^[A-Za-z]+$/.test(val)) return false;
  if (/^[A-Z]+$/.test(val)) return true;
  for (let i = 1; i < val.length; i++) {
    if (/[A-Z]/.test(val[i]) && !/[a-z]/.test(val[i + 1] ?? "")) return false;
  }
  return true;
}

/** Whether the value after an auth scheme is a credential rather than the
 *  next word of prose (same rule as the Rust redactor). */
function authValueIsSecret(scheme: string, val: string): boolean {
  const encoded =
    /[0-9=+/]/.test(val) || (/[A-Z]/.test(val) && !isWordShaped(val));
  if (scheme.toLowerCase() !== "bearer") return encoded;
  return encoded || val.length >= 16 || /[._~-]/.test(val);
}

/** Schemes after which an Authorization header value is always masked. */
const AUTH_SCHEMES = new Set([
  "bearer",
  "basic",
  "digest",
  "token",
  "bot",
  "negotiate",
  "ntlm",
  "hoba",
  "mutual",
  "apikey",
  "key",
  "sso-key",
]);

/** Whether an Authorization header value is a credential (same rule as the
 *  Rust redactor): a lone value always is; after a first word, when that word
 *  is a known or capitalised scheme or the rest looks like a token. */
function authHeaderValueIsSecret(
  scheme: string | undefined,
  val: string,
): boolean {
  if (scheme === undefined) return true;
  return (
    AUTH_SCHEMES.has(scheme.toLowerCase()) ||
    /^[A-Z]/.test(scheme) ||
    authValueIsSecret("bearer", val) ||
    /[:%]/.test(val)
  );
}

function hasAuthSecret(s: string): boolean {
  for (const m of s.matchAll(AUTH_SCHEME)) {
    if (authValueIsSecret(m[1], m[3])) return true;
  }
  return false;
}

function testOnce(re: RegExp, s: string): boolean {
  re.lastIndex = 0;
  const hit = re.test(s);
  re.lastIndex = 0;
  return hit;
}

/** Whether `s` contains a shared-manifest credential shape. */
export function hasCredentialShape(s: string): boolean {
  return (
    testOnce(PREFIX_TOKEN, s) ||
    SHAPES.some((re) => testOnce(re, s)) ||
    hasAuthSecret(s)
  );
}

function maskQuoted(val: string): string {
  const q = val[0];
  return q === '"' || q === "'" ? `${q}${MASK}${q}` : MASK;
}

function redactTokens(s: string): string {
  let out = s.replace(PREFIX_TOKEN, (_m, pre: string) => `${pre}${MASK}`);
  for (const re of SHAPES) out = out.replace(re, MASK);
  return out;
}

/** Mask userinfo, query values, fragment and token-like path segments. */
export function redactUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return redactTokens(raw);
  }
  if (!u.host) return redactTokens(raw);
  let out = `${u.protocol}//`;
  if (u.username || u.password) out += `${MASK}@`;
  out += u.host;
  out += u.pathname
    .split("/")
    .map((seg) =>
      TELEGRAM_SEGMENT.test(seg)
        ? `bot${MASK}`
        : hasCredentialShape(seg)
          ? MASK
          : seg,
    )
    .join("/");
  const q = u.search.replace(/^\?/, "");
  if (q) {
    out +=
      "?" +
      q
        .split("&")
        .map((pair) => {
          const i = pair.indexOf("=");
          if (i < 0) return pair ? MASK : "";
          return pair.slice(i + 1) ? `${pair.slice(0, i)}=${MASK}` : pair;
        })
        .join("&");
  }
  if (u.hash && u.hash !== "#") out += `#${MASK}`;
  return out;
}

/** Mask credentials anywhere in free text (same rules as the Rust redactor). */
export function redactSecretText(s: string): string {
  if (!s) return s;
  let out = s.replace(URL_RE, (m) => redactUrl(m));
  out = out.replace(
    AUTH_SCHEME,
    (m, scheme: string, ws: string, val: string) =>
      authValueIsSecret(scheme, val) ? `${scheme}${ws}${MASK}` : m,
  );
  // An Authorization header value is masked whole when it carries a known
  // scheme or looks like a credential.
  out = out.replace(
    AUTH_HEADER,
    (m, name: string, sep: string, scheme: string | undefined, val: string) =>
      authHeaderValueIsSecret(scheme, val) ? `${name}${sep}${MASK}` : m,
  );
  out = out.replace(FLAG_VALUE, (m, flag: string, ws: string, val: string) =>
    nameIsSecret(flag) ? `${flag}${ws}${maskQuoted(val)}` : m,
  );
  out = out.replace(NAME_VALUE, (m, name: string, sep: string, val: string) =>
    nameIsSecret(name) && val !== MASK
      ? `${name}${sep}${maskQuoted(val)}`
      : m,
  );
  return redactTokens(out);
}

const MAX_DEPTH = 32;

/** Deep copy of `v` with secret-named fields and credential shapes masked. */
export function redactSecretValue(v: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return MASK;
  if (typeof v === "string") return redactSecretText(v);
  if (Array.isArray(v)) return v.map((x) => redactSecretValue(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      out[k] =
        typeof child === "string" &&
        (nameIsSecret(k) || k.toLowerCase() === "env")
          ? MASK
          : k.toLowerCase() === "env" && child && typeof child === "object"
            ? Object.fromEntries(
                Object.keys(child as Record<string, unknown>).map((ek) => [
                  ek,
                  MASK,
                ]),
              )
            : redactSecretValue(child, depth + 1);
    }
    return out;
  }
  return v;
}

/** Origin a stored credential is bound to (same rule as `endpoint_origin` in
 *  redact.rs): a value without a scheme counts as https, an unparsable
 *  non-empty value is kept as written, blank is null. */
export function endpointOrigin(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  try {
    const u = new URL(t.includes("://") ? t : `https://${t}`);
    if (u.host) return u.origin;
  } catch {
    /* fall through */
  }
  return `unparsed:${t.toLowerCase()}`;
}

/** Whether two URLs share scheme, host and port. Stored credentials are bound
 *  to the origin they were saved for (see settings.rs `save`). */
export function sameOrigin(a: string, b: string): boolean {
  const x = endpointOrigin(a);
  return x !== null && !x.startsWith("unparsed:") && x === endpointOrigin(b);
}
