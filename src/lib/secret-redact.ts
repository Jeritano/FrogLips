/*
 * Credential redaction for text the renderer keeps or lets the user copy
 * (frontend diagnostics, audit args, memory candidates). Patterns come from
 * the shared security manifest (`secretPatterns`), the same source the Rust
 * redactor (src-tauri/src/redact.rs) compiles.
 */
import securityManifest from "../../src-tauri/security-manifest.json";

const MASK = "<redacted>";

const sp = securityManifest.secretPatterns;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const WORDS = sp.secretNameWords.map((w) => w.toLowerCase());
const EXEMPT = sp.nameExemptSuffixes.map((w) => w.toLowerCase());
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
const FLAG_VALUE = new RegExp(
  `((?:^|\\s)--?[a-z0-9_-]*(?:${WORD_ALT})[a-z0-9_-]*)(\\s+)("[^"]*"|'[^']*'|[^\\s"'-][^\\s"']*)`,
  "gi",
);
const NAME_VALUE = new RegExp(
  `(["']?[a-z0-9_.-]*(?:${WORD_ALT})[a-z0-9_.-]*["']?)(\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s"',;&)\\]}]+)`,
  "gi",
);
const TELEGRAM_SEGMENT = /^bot[0-9]{6,12}:[A-Za-z0-9_-]{30,}$/;

/** Whether a key, header, flag or query name marks its value as secret. */
export function nameIsSecret(name: string): boolean {
  const l = name.replace(/^[\s"'-]+|[\s"'-]+$/g, "").toLowerCase();
  if (!l || EXEMPT.some((s) => l.endsWith(s))) return false;
  return (
    WORDS.some((w) => l.includes(w)) ||
    l === "pat" ||
    l.endsWith("-pat") ||
    l.endsWith("_pat")
  );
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
    testOnce(AUTH_SCHEME, s)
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
      scheme.toLowerCase() === "bearer" || /[0-9=+/]/.test(val)
        ? `${scheme}${ws}${MASK}`
        : m,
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

/** Whether two URLs share scheme, host and port. Stored credentials are bound
 *  to the origin they were saved for (see settings.rs `save`). */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a.trim()).origin === new URL(b.trim()).origin;
  } catch {
    return false;
  }
}
