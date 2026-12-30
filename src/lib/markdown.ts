import { marked, type Token, type Tokens } from "marked";
import { markedHighlight } from "marked-highlight";
import hljs from "highlight.js/lib/core";
import type { LanguageFn } from "highlight.js";
// `plaintext` is the universal fallback for not-yet-loaded / unknown languages
// AND for fences with no info string. It is NOT bundled in highlight.js/lib/
// core, and it's a 300-byte no-op grammar, so we register it eagerly (rather
// than lazily) — every fenced block needs SOME registered language to escape
// against, and lazy-loading the fallback would race the very first render.
import plaintext from "highlight.js/lib/languages/plaintext";
import createDOMPurify from "dompurify";
import { ownValue } from "./own-key";
import { extensionForLang } from "./unsaved-code";
import {
  countHiddenChars,
  hasDirectionChars,
  hasHiddenChars,
  revealHiddenChars,
  stripDirectionChars,
  type RevealScope,
} from "./hidden-text";
import { CODE_MARK_TITLE, HIDDEN_MARK_CLASS, TEXT_MARK_TITLE } from "./copy-text";
// KaTeX (the ~260 KB typesetter + its ~270 KB of bundled fonts/CSS) is loaded
// LAZILY — see the "Lazy KaTeX" section below. A static `import katex from
// "katex"` here would drag the whole library + stylesheet into the synchronous
// markdown chunk that loads the moment a chat view mounts, even for the common
// reply that contains no math at all. We instead dynamic-`import()` katex (and
// its stylesheet) the FIRST time a message actually contains a `$…$` / `$$…$$`
// formula, mirroring the lazy highlight.js grammar plumbing further down.

// Use a DEDICATED DOMPurify instance bound to the current window, instead of
// mutating the library's default singleton. The `addHook` we register below
// rewrites `<a href>` and gates `<img src>` data URIs — those rules are
// app-specific and must NOT leak into any other potential DOMPurify consumer
// (third-party libs, dev tooling) that imports the default. Creating an
// isolated instance with `createDOMPurify(window)` keeps our hooks scoped to
// this module's sanitize call only. On non-browser environments (tests under
// jsdom still expose `window`) the factory works the same; we keep the
// `typeof document === "undefined"` SSR guard in `renderMarkdown` for safety.
const DOMPurify =
  typeof window !== "undefined" ? createDOMPurify(window) : createDOMPurify;

/* ── Lazy highlight.js grammar registration (perf) ──────────────────────── */
//
// We used to STATICALLY import ~18 grammar modules at module top, dragging
// every one of them into the synchronous `highlight` chunk that loads the
// moment a chat view mounts — even for a session that never shows a single
// fenced code block, or only ever shows `ts`. Each grammar is its own async
// chunk now (via `import.meta.glob` with `eager:false`), so the boot graph
// ships only highlight.js core; a grammar's bytes arrive the FIRST time a code
// block actually uses that language.
//
// The wrinkle: `renderMarkdown` (and `marked-highlight`'s `highlight`
// callback) are SYNCHRONOUS, but dynamic `import()` is async. So the first
// render of a not-yet-loaded language falls back to a plaintext highlight
// (still tagged `language-<lang>` by `langPrefix`, so the label/copy chrome
// and tests are unaffected) and kicks off the async grammar load. When the
// grammar lands we register it, drop any memoized HTML that was rendered
// against the plaintext fallback, and notify subscribers so the chat view can
// re-render the now-highlightable blocks. Unknown / unsupported languages stay
// permanently on the plaintext fallback — exactly hljs's own behavior.

// Canonical grammar name → its lazy module loader. Each dynamic `import()` of a
// `highlight.js/lib/languages/*` subpath is code-split by Rollup/Vite into its
// own async chunk, so NONE of these grammars ship in the boot graph — a
// grammar's bytes are fetched only the first time a code block uses it. (We use
// an explicit map rather than `import.meta.glob` so the bundler sees concrete
// bare-specifier imports and we never glob across the node_modules boundary.)
type GrammarLoader = () => Promise<{ default: LanguageFn }>;
const loaderByName = new Map<string, GrammarLoader>([
  ["javascript", () => import("highlight.js/lib/languages/javascript")],
  ["typescript", () => import("highlight.js/lib/languages/typescript")],
  ["python", () => import("highlight.js/lib/languages/python")],
  ["rust", () => import("highlight.js/lib/languages/rust")],
  ["bash", () => import("highlight.js/lib/languages/bash")],
  ["shell", () => import("highlight.js/lib/languages/shell")],
  ["json", () => import("highlight.js/lib/languages/json")],
  ["css", () => import("highlight.js/lib/languages/css")],
  ["xml", () => import("highlight.js/lib/languages/xml")],
  ["sql", () => import("highlight.js/lib/languages/sql")],
  ["yaml", () => import("highlight.js/lib/languages/yaml")],
  ["markdown", () => import("highlight.js/lib/languages/markdown")],
  ["go", () => import("highlight.js/lib/languages/go")],
  ["java", () => import("highlight.js/lib/languages/java")],
  ["csharp", () => import("highlight.js/lib/languages/csharp")],
  ["cpp", () => import("highlight.js/lib/languages/cpp")],
  ["dockerfile", () => import("highlight.js/lib/languages/dockerfile")],
  ["diff", () => import("highlight.js/lib/languages/diff")],
]);

// Alias → canonical grammar name. Mirrors the old explicit registerLanguage
// alias calls (js→javascript, html→xml, sh/zsh→bash, …). Anything not listed
// is assumed to already BE a canonical grammar name (e.g. "python", "rust").
const GRAMMAR_ALIASES: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  tsx: "typescript",
  py: "python",
  rs: "rust",
  sh: "bash",
  zsh: "bash",
  html: "xml",
  yml: "yaml",
  md: "markdown",
  cs: "csharp",
  c: "cpp",
};

function canonicalGrammar(lang: string): string {
  return ownValue(GRAMMAR_ALIASES, lang) ?? lang;
}

// Names we've already kicked off (or completed) a load for — so a code-heavy
// reply doesn't fire N concurrent imports of the same grammar.
const grammarLoadStarted = new Set<string>();

// Re-render subscribers. When a lazily-loaded asset finishes (a highlight.js
// grammar OR — see the Lazy KaTeX section below — the KaTeX typesetter) we bump
// a version and notify, letting the chat view (MessageList) invalidate its
// markdown memo and re-render so the previously-fallback block (plaintext code /
// raw-TeX math) renders for real. The exported names keep the `grammar` prefix
// for backward compat — MessageList already subscribes via them — but the
// channel is shared by both lazy loaders so a KaTeX load reuses the SAME
// subscription and needs no MessageList change.
let grammarVersion = 0;
const grammarSubscribers = new Set<() => void>();

/**
 * Subscribe to "a lazily-loaded render asset just landed" events (a grammar or
 * the KaTeX typesetter). Returns an unsubscribe fn. Used by MessageList to
 * re-render blocks that first rendered against a fallback (plaintext code, or
 * raw-TeX math) before the real asset finished loading.
 */
export function subscribeGrammarLoad(cb: () => void): () => void {
  grammarSubscribers.add(cb);
  return () => grammarSubscribers.delete(cb);
}

/** Monotonic counter bumped each time a lazy render asset lands (for useSyncExternalStore). */
export function getGrammarVersion(): number {
  return grammarVersion;
}

/**
 * Hook invoked AFTER a lazy render asset (grammar or KaTeX) lands. Set by
 * MessageList so markdown.ts can drop the per-message + per-prefix HTML memos
 * that were produced against a fallback. Kept as an injectable callback to
 * avoid an import cycle (markdown.ts must not import the React component that
 * consumes it).
 */
let onGrammarRegistered: (() => void) | null = null;
export function setGrammarCacheInvalidator(fn: (() => void) | null): void {
  onGrammarRegistered = fn;
}

/**
 * Bump the shared version, drop the host's HTML memos, and notify React
 * subscribers — called by BOTH the lazy grammar loader and the lazy KaTeX
 * loader once their async chunk lands, so a stale fallback render re-runs
 * against the real asset.
 */
function notifyLazyAssetLoaded(): void {
  grammarVersion++;
  onGrammarRegistered?.();
  for (const cb of grammarSubscribers) cb();
}

/**
 * Ensure a grammar is registered. If already registered (or in flight, or has
 * no loader) this is a no-op. Otherwise it imports the grammar chunk, registers
 * it under its canonical name, and notifies subscribers. Synchronous callers
 * (the `highlight` callback) fire-and-forget this and use the plaintext
 * fallback until the registration lands.
 */
function ensureGrammar(canonical: string): void {
  if (hljs.getLanguage(canonical)) return;
  if (grammarLoadStarted.has(canonical)) return;
  const loader = loaderByName.get(canonical);
  if (!loader) {
    // No such grammar — mark started so we never retry; plaintext forever.
    grammarLoadStarted.add(canonical);
    return;
  }
  grammarLoadStarted.add(canonical);
  void loader()
    .then((mod) => {
      // Guard against a duplicate registration from a racing caller.
      if (!hljs.getLanguage(canonical)) {
        hljs.registerLanguage(canonical, mod.default);
      }
      // Drop memoized HTML built against the plaintext fallback + re-render so
      // the next pass re-highlights with the real grammar.
      notifyLazyAssetLoaded();
    })
    .catch(() => {
      // Load failed (offline chunk fetch, etc.) — leave on plaintext. Keep it
      // in grammarLoadStarted so we don't hammer a broken chunk every render.
    });
}

// Eagerly register the universal fallback so the synchronous highlight path
// always has a registered language to escape against (no throw, no warning).
hljs.registerLanguage("plaintext", plaintext);

/** A fenced block's language name: letters, digits and `_+#.-`, short. */
const SAFE_LANGUAGE = /^[A-Za-z0-9_+#.-]{1,32}$/;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  tab: "\t",
  newline: "\n",
};

/**
 * The language a fence's info string names, or "" when it names none that is
 * safe: character references are decoded first (the HTML parser would decode
 * them inside the class attribute), the first word is taken, and only a
 * {@link SAFE_LANGUAGE} name is kept. The block's class is then exactly
 * `hljs language-<name>`, so model text cannot add a class of the app's.
 */
export function safeFenceLanguage(info: string | null | undefined): string {
  const decoded = String(info ?? "").replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]+));?/g,
    (m, dec?: string, hex?: string, name?: string) => {
      const cp = dec ? Number(dec) : hex ? parseInt(hex, 16) : null;
      if (cp != null) return cp <= 0x10ffff ? String.fromCodePoint(cp) : " ";
      return ownValue(NAMED_ENTITIES, (name ?? "").toLowerCase()) ?? m;
    },
  );
  const first = decoded.trim().split(/\s+/)[0] ?? "";
  return SAFE_LANGUAGE.test(first) ? first : "";
}

marked.use(
  markedHighlight({
    emptyLangClass: "hljs",
    langPrefix: "hljs language-",
    highlight(code, lang) {
      // Resolve aliases (ts→typescript) before checking registration so a
      // first `ts` block triggers the typescript load, not a "ts" lookup miss.
      const canonical = lang ? canonicalGrammar(lang) : "";
      if (canonical && !hljs.getLanguage(canonical)) {
        // Not registered yet — kick off the async grammar load (no-op if it's
        // already in flight or unknown) and fall back to plaintext for THIS
        // synchronous render. A re-render after the grammar lands highlights it
        // for real (see ensureGrammar / subscribeGrammarLoad).
        ensureGrammar(canonical);
      }
      // `plaintext` is registered eagerly above — always available, even with
      // zero lazy grammars loaded — so the fallback escapes cleanly.
      const language = hljs.getLanguage(canonical) ? canonical : "plaintext";
      try {
        return hljs.highlight(code, { language }).value;
      } catch {
        return code;
      }
    },
  }),
);

// marked calls the newest walkTokens first, so this runs before the
// highlighter picks a grammar and before the block's class is built.
marked.use({
  walkTokens(token) {
    if (token.type === "code") {
      const code = token as Tokens.Code;
      code.lang = safeFenceLanguage(code.lang);
    }
  },
});

marked.setOptions({
  gfm: true,
  breaks: true,
});

// Sanitize: forbid HTML in markdown source, escape any < that survives.
function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Custom renderer: route raw HTML to text (no embedded HTML allowed).
// NOTE: we used to override `renderer.link` here too, but that path calls
// `this.parser.parseInline(tokens)` internally — and the renderer instance
// created via `new marked.Renderer()` never gets a `parser` attached
// because we mount it via `marked.use({ renderer })`. That blew up on every
// markdown render containing a link with `undefined is not an object
// (evaluating 'this.parser.parseInline')`. The target="_blank" + rel="…"
// behaviour is already handled by DOMPurify's afterSanitizeAttributes hook
// below, so the override was redundant.
const renderer = new marked.Renderer();
renderer.html = function ({ raw }: Tokens.HTML | Tokens.Tag) {
  return escapeHtml(raw);
};
marked.use({ renderer });

// Allow only the elements + attributes marked produces — plus hljs spans for
// syntax highlighting. Drops javascript:, data: (except in img src already
// gated by CSP), and any DOM-clobbering attributes.
const PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    "a",
    "p",
    "span",
    "br",
    "hr",
    "strong",
    "em",
    "del",
    "code",
    "pre",
    "ul",
    "ol",
    "li",
    "blockquote",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
    "img",
  ],
  ALLOWED_ATTR: ["href", "title", "target", "rel", "class", "src", "alt"],
  ALLOW_DATA_ATTR: false,
  FORBID_TAGS: [
    "style",
    "script",
    "iframe",
    "object",
    "embed",
    "form",
    "input",
    "button",
  ],
  FORBID_ATTR: [
    "onerror",
    "onload",
    "onclick",
    "onmouseover",
    "onfocus",
    "onblur",
  ],
  // Whitelist URI schemes via DOMPurify's own policy. Element-specific
  // restrictions are layered on top in the `afterSanitizeAttributes` hook
  // below — in particular `<a href>` is restricted there to https/http/
  // mailto/# only, even though `data:` clears this regex (it must, because
  // `<img src=data:image/...>` is allowed).
  ALLOWED_URI_REGEXP:
    /^(?:https?|mailto|data):|^[^a-z]|^[a-z][a-z0-9+.-]*$|^[./?#]/i,
};

// Element-specific href policy. The `ALLOWED_URI_REGEXP` above must permit
// `data:` so legitimate inline-image src attributes survive — but a `data:`
// URL on an <a href> is an HTML-smuggling vector (click-to-render attacker
// HTML inside the app's origin). This hook scrubs any <a href> whose scheme
// isn't one of: https, http, mailto, or a fragment identifier (`#…`).
//   - relative paths (no scheme) are allowed; URL parsing detects them.
//   - protocol-relative (`//example.com`) is treated as https.
//   - everything else (data:, javascript:, file:, vbscript:, custom:…) is
//     stripped and the link is downgraded to a non-clickable span-like
//     `href="#"`.
const A_HREF_ALLOWED_SCHEMES = new Set(["http:", "https:", "mailto:"]);
// C0 + DEL + C1 + bidi/zero-width/BOM. Built via RegExp constructor +
// explicit \u code points so the source remains reviewable in diffs.
const HREF_CONTROL_BIDI_RE = new RegExp(
  "[\\u0000-\\u001F\\u007F-\\u009F" +
    "\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069" +
    "\\u2028\\u2029\\uFEFF]",
);

function isSafeAnchorHref(href: string): boolean {
  const h = href.trim();
  if (!h) return false;
  // Fragment-only is always safe (in-page anchor).
  if (h.startsWith("#")) return true;
  // Scheme-relative — treat as https.
  if (h.startsWith("//")) return true;
  // Bare path / query — relative, no scheme.
  if (
    h.startsWith("/") ||
    h.startsWith("./") ||
    h.startsWith("../") ||
    h.startsWith("?")
  ) {
    return true;
  }
  // Reject anything carrying an embedded NUL / control / bidi / zero-width
  // char that the URL parser might fold differently than the renderer.
  if (HREF_CONTROL_BIDI_RE.test(h)) {
    return false;
  }
  try {
    // Base URL is arbitrary — we only care about the resolved protocol.
    const u = new URL(h, "https://example.invalid/");
    return A_HREF_ALLOWED_SCHEMES.has(u.protocol);
  } catch {
    // Unparseable → treat as a relative ref (safe).
    return true;
  }
}

/** Classes model output may carry: on `<code>`, `hljs` and one safe
 *  `language-<name>`; on `<span>`, highlight.js token classes. The app adds
 *  its own classes only after sanitizing. */
function keptClasses(tag: string, value: string): string {
  const tokens = value.split(/\s+/).filter(Boolean);
  if (tag === "CODE") {
    const lang = tokens.find(
      (t) => t.startsWith("language-") && SAFE_LANGUAGE.test(t.slice("language-".length)),
    );
    return [...(tokens.includes("hljs") ? ["hljs"] : []), ...(lang ? [lang] : [])].join(" ");
  }
  if (tag === "SPAN") {
    return tokens
      .filter((t) => /^hljs-[A-Za-z0-9_-]{1,40}$/.test(t) || /^[A-Za-z][A-Za-z0-9]{0,30}_+$/.test(t))
      .join(" ");
  }
  return "";
}

// Belt-and-suspenders on top of ALLOWED_URI_REGEXP: enforce target/rel and
// kill any remote/data-non-image <img> sources.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  const cls = node.getAttribute?.("class");
  if (cls != null) {
    const kept = keptClasses(node.tagName, cls);
    if (kept) node.setAttribute("class", kept);
    else node.removeAttribute("class");
  }
  if (node.tagName === "A") {
    const a = node as HTMLAnchorElement;
    // <a>-specific scheme allowlist. Strips any href whose resolved
    // protocol is not http(s)/mailto/fragment, even if ALLOWED_URI_REGEXP
    // let it through (notably `data:` — needed by <img src> but never
    // safe on a clickable anchor).
    const href = a.getAttribute("href") ?? "";
    if (!isSafeAnchorHref(href)) {
      a.setAttribute("href", "#");
    }
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
  }
  // Restrict <img src>: a model-authored remote URL is a tracking-pixel /
  // IP-exfil vector that loads on render. Allow ONLY inline data:image/*
  // sources — never remote http(s) — and drop the node entirely otherwise.
  if (node.tagName === "IMG") {
    const img = node as HTMLImageElement;
    const src = (img.getAttribute("src") ?? "").trim();
    if (!/^data:image\//i.test(src)) {
      img.removeAttribute("src");
      img.remove();
    }
  }
});

/* ── Citation chip post-processor ───────────────────────────────────────── */
//
// Runs AFTER DOMPurify. Walks text nodes that live inside <code> tags (and
// not inside <pre><code>…</code></pre> code blocks — we don't want to
// chip-ify lines inside fenced syntax-highlighted code, only the small
// inline `path/foo.rs:42` mentions). For each text node, scans for
// path-shaped substrings ending in a known code-file extension and wraps
// them in <a class="citation-chip" data-path="…" data-line="…">basename</a>.
//
// XSS hardening: chips are constructed via document.createElement +
// textContent — never innerHTML — so a path that contains characters that
// would otherwise be HTML-meaningful (e.g. `'`) can't escape the attribute
// quoting.

const CITATION_EXTS = "rs|ts|tsx|js|jsx|py|md|json|toml|yml|yaml|sh|html|css";

// Citations are WORKSPACE-RELATIVE references only. We deliberately do NOT
// match absolute (`/...`) or home-relative (`~/...`) paths: a model that
// writes `` `/Users/you/.ssh/id_ed25519` `` must never become a one-click
// "open arbitrary file" chip. A leading `(?<![A-Za-z0-9_./~-])` boundary
// rejects matches preceded by `/` or `~`, so an absolute path can't be
// chip-ified by matching only its relative tail. The relative form still
// requires ≥ 1 path separator so bare filenames like `index.js` (which could
// be npm package refs) aren't chip-ified.
const CITATION_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_./~-])` +
    String.raw`[A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)+\.(?:${CITATION_EXTS})` +
    // The whole extension: without this `ts` would match the start of `tsx`.
    String.raw`(?![A-Za-z0-9_])` +
    String.raw`(?::(\d+))?`,
  "g",
);

function basenameWithLine(match: string): string {
  // Strip line suffix, take basename, then re-append line if present.
  const lineIdx = match.lastIndexOf(":");
  const hasLine = lineIdx > 0 && /^\d+$/.test(match.slice(lineIdx + 1));
  const pathPart = hasLine ? match.slice(0, lineIdx) : match;
  const linePart = hasLine ? match.slice(lineIdx) : "";
  const slash = pathPart.lastIndexOf("/");
  const base = slash >= 0 ? pathPart.slice(slash + 1) : pathPart;
  return base + linePart;
}

function splitPathAndLine(match: string): {
  path: string;
  line: string | null;
} {
  const lineIdx = match.lastIndexOf(":");
  if (lineIdx > 0 && /^\d+$/.test(match.slice(lineIdx + 1))) {
    return { path: match.slice(0, lineIdx), line: match.slice(lineIdx + 1) };
  }
  return { path: match, line: null };
}

/**
 * Chip-ify inline `<code>` elements that contain path-shaped text.
 *
 * Exported for unit tests — production code should use `renderMarkdown` which
 * runs this automatically.
 */
export function chipifyCitations(root: HTMLElement | DocumentFragment): void {
  // Inline <code> only — skip block <pre><code> to avoid messing with
  // syntax-highlighted source listings.
  const inlineCodes = root.querySelectorAll("code");
  for (const code of Array.from(inlineCodes)) {
    if (code.parentElement && code.parentElement.tagName === "PRE") continue;
    // A single text-node child is the common marked output for `inline`.
    // We tolerate multiple text nodes (e.g. mixed with hljs spans) by
    // iterating childNodes.
    const text = code.textContent ?? "";
    if (!text) continue;
    // Quick rejection — at least one of our extensions must appear or the
    // regex can't match.
    if (
      !/\.(rs|ts|tsx|js|jsx|py|md|json|toml|yml|yaml|sh|html|css)\b/.test(text)
    ) {
      continue;
    }
    // Reset stickiness for each fresh string (CITATION_RE is /g).
    // Perf (low/optimization): we do NOT pre-`.test()` here. The expensive
    // lookbehind+path-alternation regex was previously walked twice per node
    // (a standalone test() then the exec loop). The single exec loop below
    // already short-circuits on no match; we track `produced` so a no-match
    // node skips the DOM rebuild (the tail still appends the full text, so a
    // non-empty `frag` alone can't tell us whether a chip was emitted).
    CITATION_RE.lastIndex = 0;

    // Hoist `code.ownerDocument` once per loop
    // body and fall back to the global `document` so we drop the five
    // `code.ownerDocument!` non-null assertions that previously littered
    // this block. A detached node has a non-null ownerDocument by spec,
    // but the null-assertion cluster read as "we kept hitting the lint
    // wall" — explicit fallback is cleaner.
    const doc = code.ownerDocument ?? document;
    // Build a fragment that interleaves chip anchors with text segments,
    // then replace the inline <code>'s contents wholesale.
    const frag = doc.createDocumentFragment();
    let lastIndex = 0;
    let produced = false;
    let m: RegExpExecArray | null;
    while ((m = CITATION_RE.exec(text)) !== null) {
      if (m.index > lastIndex) {
        frag.appendChild(doc.createTextNode(text.slice(lastIndex, m.index)));
      }
      const matchStr = m[0];
      const { path, line } = splitPathAndLine(matchStr);
      // Reject path-traversal segments — a relative citation must never be
      // able to escape the workspace via `..`. Emit the literal text instead
      // of a clickable chip. The click handler re-checks as defense in depth.
      if (path.split("/").some((seg) => seg === "..")) {
        frag.appendChild(doc.createTextNode(matchStr));
        lastIndex = m.index + matchStr.length;
        continue;
      }
      const a = doc.createElement("a");
      a.className = "citation-chip";
      a.setAttribute("data-path", path);
      if (line) a.setAttribute("data-line", line);
      a.setAttribute("title", matchStr);
      // href="#" so it looks/feels like a link; the click handler in
      // ChatWindow intercepts and prevents default.
      a.setAttribute("href", "#");
      a.textContent = basenameWithLine(matchStr);
      frag.appendChild(a);
      produced = true;
      lastIndex = m.index + matchStr.length;
    }
    // No chip emitted → leave the <code> untouched (avoids needless DOM
    // rebuild for nodes that passed the cheap pre-filter but matched no
    // path-shaped citation).
    if (!produced) continue;
    if (lastIndex < text.length) {
      frag.appendChild(doc.createTextNode(text.slice(lastIndex)));
    }
    // We produced at least one chip — commit the rebuilt contents.
    // Replace the <code>'s children with the new fragment. The <code>
    // wrapper itself stays — the chip just lives inside it.
    while (code.firstChild) code.removeChild(code.firstChild);
    code.appendChild(frag);
  }
}

/* ── Hidden characters in code and text ─────────────────────────────────── */
//
// Code is what people copy and run, so in code blocks and inline code every
// character the shared hidden-text rule removes (bidi controls, zero-width,
// tag and control characters) is taken out of the text and shown in its place
// as a mark drawn by CSS from `data-hidden`. In the rest of a message the
// characters that change the order text is drawn in get the same marks, so
// prose is drawn in the order it is stored. Marks are not text, so what is
// shown is what Copy, Save and a selection take, in that order.

/** Text nodes under `node`, in document order. */
function textNodesUnder(node: Node, out: Text[] = []): Text[] {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) out.push(child as Text);
    else if (child.nodeType === Node.ELEMENT_NODE) textNodesUnder(child, out);
  }
  return out;
}

/** Swap `node` for its text with the characters `scope` covers as marks. */
function markHiddenIn(node: Text, scope: RevealScope, title: string): void {
  const doc = node.ownerDocument ?? document;
  const frag = doc.createDocumentFragment();
  for (const part of revealHiddenChars(node.nodeValue ?? "", scope)) {
    if (!part.hidden) {
      frag.appendChild(doc.createTextNode(part.text));
      continue;
    }
    const mark = doc.createElement("span");
    mark.className = HIDDEN_MARK_CLASS;
    mark.setAttribute("data-hidden", part.text);
    mark.setAttribute("title", title);
    frag.appendChild(mark);
  }
  node.parentNode?.replaceChild(frag, node);
}

/**
 * Replace hidden characters in every `code` element under `root` with marks,
 * and note on each `code` how many it held (`data-hidden-chars`).
 *
 * Exported for unit tests — production code should use `renderMarkdown`.
 */
export function revealHiddenInCode(root: HTMLElement | DocumentFragment): void {
  for (const code of Array.from(root.querySelectorAll("code"))) {
    let count = 0;
    for (const node of textNodesUnder(code)) {
      const text = node.nodeValue ?? "";
      if (!hasHiddenChars(text)) continue;
      count += countHiddenChars(text);
      markHiddenIn(node, "all", CODE_MARK_TITLE);
    }
    if (count > 0) code.setAttribute("data-hidden-chars", String(count));
  }
}

/**
 * Replace the characters that change the order text is drawn in with marks,
 * in every text node under `root` outside `pre` and `code`.
 *
 * Exported for unit tests — production code should use `renderMarkdown`.
 */
export function revealDirectionInText(root: HTMLElement | DocumentFragment): void {
  const nodes: Text[] = [];
  collectTextNodes(root, nodes);
  for (const node of nodes) {
    if (hasDirectionChars(node.nodeValue ?? "")) markHiddenIn(node, "direction", TEXT_MARK_TITLE);
  }
}

/** `text` escaped as HTML, with the characters `scope` covers shown as the
 *  same marks. */
function revealedHtml(text: string, scope: RevealScope = "all"): string {
  const any = scope === "all" ? hasHiddenChars(text) : hasDirectionChars(text);
  if (!any) return escapeHtml(text);
  const title = scope === "all" ? CODE_MARK_TITLE : TEXT_MARK_TITLE;
  return revealHiddenChars(text, scope)
    .map((p) =>
      p.hidden
        ? `<span class="${HIDDEN_MARK_CLASS}" data-hidden="${escapeHtml(p.text).replace(/"/g, "&quot;")}" title="${title}"></span>`
        : escapeHtml(p.text),
    )
    .join("");
}

/* ── Code-block header post-processor ───────────────────────────────────── */
//
// Runs AFTER DOMPurify, same as chipifyCitations. Wraps each fenced
// `<pre><code class="hljs language-x">` block in a `.code-block` div with a
// header row: language label + Copy / Save / soft-wrap-toggle buttons. The
// <button>s are built here via document.createElement — PURIFY_CONFIG
// deliberately FORBIDs <button>, so a model can never author one; ours are
// injected post-sanitize and carry no inline handlers (clicks are handled by
// hooks/useCodeBlockButtons on an element around them, keeping this output a
// pure string).

/**
 * Wrap `<pre><code>` blocks in a `.code-block` header chrome.
 *
 * Exported for unit tests — production code should use `renderMarkdown`
 * which runs this automatically.
 */
export function wrapCodeBlocks(root: HTMLElement | DocumentFragment): void {
  for (const pre of Array.from(root.querySelectorAll("pre"))) {
    // Idempotence guard: skip blocks that already carry the chrome.
    if (pre.parentElement?.classList.contains("code-block")) continue;
    const code = pre.querySelector("code");
    if (!code) continue;
    const doc = pre.ownerDocument ?? document;
    // marked-highlight emits `hljs language-<lang>` (or bare `hljs` for a
    // fence with no info string) — fall back to a generic "code" label.
    const langMatch = /\blanguage-([\w#+.-]+)/.exec(code.className);
    const lang =
      langMatch && langMatch[1] !== "plaintext" ? langMatch[1] : "code";

    const wrapper = doc.createElement("div");
    wrapper.className = "code-block";
    const header = doc.createElement("div");
    header.className = "code-block-header";
    const label = doc.createElement("span");
    label.className = "code-lang";
    label.textContent = lang;
    // Code that held hidden characters says so in its header.
    const hidden = Number(code.getAttribute("data-hidden-chars") ?? 0);
    const badge = hidden > 0 ? doc.createElement("span") : null;
    if (badge) {
      badge.className = "code-hidden-badge";
      badge.textContent = `${hidden} hidden character${hidden === 1 ? "" : "s"}`;
      badge.title =
        "This code held characters that do not show or that change the order text is drawn in. Each is shown as a mark and left out when you copy or save the code.";
    }
    // Button group: soft-wrap toggle, Save, Copy. All handled by
    // hooks/useCodeBlockButtons — no inline handlers.
    const actions = doc.createElement("span");
    actions.className = "code-block-actions";
    const wrapBtn = doc.createElement("button");
    wrapBtn.className = "code-wrap-btn";
    wrapBtn.type = "button";
    wrapBtn.title = "Toggle soft wrap";
    wrapBtn.textContent = "Wrap";
    const dlBtn = doc.createElement("button");
    dlBtn.className = "code-download-btn";
    dlBtn.type = "button";
    // Inferred filename — the delegated handler reads `data-filename` for
    // the suggested name. e.g. python → snippet.py.
    const ext = extensionForLang(lang);
    dlBtn.setAttribute("data-filename", `snippet.${ext}`);
    dlBtn.title = "Save to a file…";
    dlBtn.textContent = "Save";
    const btn = doc.createElement("button");
    btn.className = "code-copy-btn";
    btn.type = "button";
    btn.textContent = "Copy";
    actions.appendChild(wrapBtn);
    actions.appendChild(dlBtn);
    actions.appendChild(btn);
    header.appendChild(label);
    if (badge) header.appendChild(badge);
    header.appendChild(actions);
    pre.replaceWith(wrapper);
    wrapper.appendChild(header);
    wrapper.appendChild(pre);
  }
}

/* ── KaTeX math pre/post-pass ───────────────────────────────────────────── */
//
// Math is EXTRACTED from the markdown source BEFORE marked runs — marked
// would otherwise mangle TeX (`*` becomes <em>, `\(` is a markdown escape
// sequence that collapses to `(`, `_` opens emphasis…). Each math span is
// replaced by a placeholder built from Unicode private-use sentinels
// (U+E000 <index> U+E001) that survives marked AND DOMPurify untouched as
// plain text. After sanitization the placeholder text nodes are swapped for
// rendered KaTeX output (or, before the lazy KaTeX chunk has landed, a raw-TeX
// placeholder span that re-renders once it does — see the Lazy KaTeX section).
//
// Sanitizer note: KaTeX markup (<span class="katex">…, MathML <math>…) is
// NOT in PURIFY_CONFIG's allowlist and must not be — widening the allowlist
// for model-authored HTML would grow the XSS surface for every message. The
// KaTeX HTML is instead injected AFTER DOMPurify, which is safe because it
// is generated locally by KaTeX's renderToString from a plain-text TeX string
// with throwOnError:false — KaTeX escapes its input, so the output cannot
// carry attacker-controlled markup. The raw-TeX placeholder shown pre-load is
// likewise built by escaping the TeX string, so it carries no markup either.

interface MathSegment {
  tex: string;
  display: boolean;
  /** The source text the placeholder replaced, delimiters included. */
  raw?: string;
}

const MATH_OPEN = "\uE000";
const MATH_CLOSE = "\uE001";
const MATH_TOKEN_RE = /\uE000(\d+)\uE001/g;

/* ── Lazy KaTeX loading (perf) ──────────────────────────────────────────── */
//
// KaTeX is dynamic-`import()`ed (along with its stylesheet) the FIRST time a
// message actually contains a formula — so a no-math reply never pulls the
// ~260 KB typesetter + ~270 KB of fonts/CSS into the chat boot graph. This
// mirrors the lazy highlight.js grammar plumbing above: `renderTex` is
// SYNCHRONOUS (it runs inside the post-sanitize DOM pass), but `import()` is
// async, so the first render of a formula before KaTeX has landed emits a
// readable raw-TeX placeholder and kicks off the load. When KaTeX lands we drop
// the (placeholder-tainted) per-formula memo + the message HTML memos and
// notify subscribers, so the chat view re-renders with real typesetting.

// Resolved KaTeX module default (`null` until the first formula triggers the
// load). We hold the MODULE OBJECT, not a bound `renderToString` reference, and
// access `.renderToString` at call time — so a test that spies on
// `katex.renderToString` still intercepts our calls. `import type` is erased at
// compile time (zero runtime bytes), so the lazy-load win is intact while we
// keep KaTeX's exact types.
type KatexModule = typeof import("katex").default;
type KatexOptions = import("katex").KatexOptions;
let katexMod: KatexModule | null = null;
let katexLoadStarted = false;

// Kick off the one-time KaTeX (+ stylesheet) load. No-op once started/loaded.
// On resolve we invalidate the placeholder-tainted caches and notify so any
// already-rendered formula re-typesets for real.
function ensureKatex(): void {
  if (katexMod || katexLoadStarted) return;
  katexLoadStarted = true;
  // Load the JS and the layout stylesheet (+ bundled fonts) together so the
  // glyphs are correctly positioned the instant `.katex` markup appears. The
  // CSS import resolves to a side-effecting chunk under Vite. We don't gate the
  // JS readiness on the CSS settling — the worst case is one frame of
  // unstyled-but-present math, immediately corrected.
  void import("katex/dist/katex.min.css").catch(() => {
    // A failed stylesheet fetch shouldn't block typesetting — math still
    // renders, just unstyled until a later load. Swallow.
  });
  void import("katex")
    .then((mod) => {
      katexMod = mod.default;
      // Drop the per-formula memo: any entry created while KaTeX was loading is
      // a placeholder, not real markup, and must not be served on re-render.
      katexCache.clear();
      // Drop the host HTML memos + re-render so placeholders become real math.
      notifyLazyAssetLoaded();
    })
    .catch(() => {
      // Load failed (offline chunk fetch, etc.). Allow a retry on the next
      // formula sighting rather than permanently stranding math as raw TeX.
      katexLoadStarted = false;
    });
}

// Raw-TeX placeholder shown for ONE render while KaTeX loads. Escaped (it's
// injected via innerHTML by renderMathPlaceholders) and tagged so it can be
// styled/identified; the wrapper re-renders into real KaTeX once the module
// lands (see ensureKatex → notifyLazyAssetLoaded).
function texPlaceholder(tex: string, display: boolean): string {
  const cls = display ? "katex-pending katex-pending-display" : "katex-pending";
  return `<span class="${cls}">${escapeHtml(tex)}</span>`;
}

// Per-formula render memo. The message-level markdownCache in MessageList
// caches whole renderMarkdown outputs, but during streaming the message text
// changes on every chunk — missing that cache while formulas early in the
// message are already final. Memoizing per (tex, mode) keeps KaTeX (the
// slowest stage of the pipeline) from re-typesetting them each chunk. FIFO
// eviction bounds it, mirroring markdownCache.
const KATEX_CACHE_MAX = 300;
const MAX_TEX_CHARS = 10_000;
const MAX_TEX_BRACE_DEPTH = 100;
function maxBraceDepth(s: string): number {
  let d = 0;
  let max = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 123 /* { */) {
      d++;
      if (d > max) max = d;
    } else if (c === 125 /* } */ && d > 0) d--;
  }
  return max;
}
/** Largest one TeX length may be, in ems. KaTeX caps positive lengths at it;
 *  a formula with a negative length past it is not typeset. */
const MAX_TEX_SIZE_EM = 20;
/** Most a formula's negative lengths (backward moves, lowered boxes) may add up to. */
const MAX_TEX_NEGATIVE_TOTAL_EM = 20;
/** Largest row spacing factor (`\arraystretch`) a formula may set. */
const MAX_TEX_ARRAYSTRETCH = 4;
/** Most parse-tree objects looked at per formula. */
const MAX_TEX_TREE_NODES = 50_000;
/** TeX points per absolute unit, as KaTeX converts them (10pt = 1em). */
const TEX_PT_PER_UNIT: Readonly<Record<string, number>> = {
  pt: 1,
  mm: 7227 / 2540,
  cm: 7227 / 254,
  in: 72.27,
  bp: 803 / 800,
  pc: 12,
  dd: 1238 / 1157,
  cc: 14856 / 1157,
  nd: 685 / 642,
  nc: 1370 / 107,
  sp: 1 / 65536,
  px: 803 / 800,
};

/** A TeX length in ems at normal size, or null for a unit KaTeX does not know. */
function texLengthEm(n: number, unit: string): number | null {
  if (unit === "em") return n;
  if (unit === "ex") return n * 0.431;
  if (unit === "mu") return n / 18;
  const pt = ownValue(TEX_PT_PER_UNIT, unit);
  return pt === undefined ? null : (n * pt) / 10;
}

/**
 * True when no length in a parsed formula (macros already expanded) is below
 * -MAX_TEX_SIZE_EM, its negative lengths together stay within
 * MAX_TEX_NEGATIVE_TOTAL_EM, and no array stretches rows past the limit.
 */
function texTreeWithinBounds(tree: unknown): boolean {
  let negative = 0;
  let visited = 0;
  const seen = new Set<object>();
  const stack: unknown[] = [tree];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    if (++visited > MAX_TEX_TREE_NODES) return false;
    const rec = node as Record<string, unknown>;
    if (typeof rec.number === "number" && typeof rec.unit === "string") {
      const em = texLengthEm(rec.number, rec.unit);
      if (em === null || !Number.isFinite(em) || em < -MAX_TEX_SIZE_EM) return false;
      if (em < 0) {
        negative -= em;
        if (negative > MAX_TEX_NEGATIVE_TOTAL_EM) return false;
      }
    }
    const stretch = rec.arraystretch;
    if (typeof stretch === "number" && !(stretch <= MAX_TEX_ARRAYSTRETCH)) return false;
    for (const [key, value] of Object.entries(rec)) {
      // `loc` points back at the lexer and the source text, not at the formula.
      if (key !== "loc" && value !== null && typeof value === "object") stack.push(value);
    }
  }
  return true;
}

/**
 * Whether `tex` may be typeset: it parses to a tree within the length bounds,
 * or it is malformed (KaTeX then shows it as error text, which draws no
 * lengths). Fails closed when the parse step is unavailable or crashes.
 */
function texWithinBounds(
  k: KatexModule,
  tex: string,
  settings: KatexOptions,
): boolean {
  const parse = (k as unknown as { __parse?: (t: string, o: object) => unknown })
    .__parse;
  if (typeof parse !== "function") return false;
  let tree: unknown;
  try {
    tree = parse(tex, { ...settings, strict: "ignore" });
  } catch (e) {
    return e instanceof k.ParseError;
  }
  return texTreeWithinBounds(tree);
}

const katexCache = new Map<string, string>();
/** Typeset `source`. The result holds none of the characters that reorder
 *  text, whether the source holds them or a command such as \char builds them. */
function renderTex(source: string, display: boolean): string {
  const tex = stripDirectionChars(source);
  const key = (display ? "D:" : "I:") + tex;
  const hit = katexCache.get(key);
  if (hit !== undefined) return hit;
  // KaTeX not loaded yet: emit a raw-TeX placeholder and trigger the lazy load.
  // Deliberately NOT cached — a later render (after the module lands + the memo
  // is cleared) must produce real typesetting, not a stale placeholder.
  if (!katexMod) {
    ensureKatex();
    return texPlaceholder(tex, display);
  }
  // Access `.renderToString` at call time (not a captured reference) so a test
  // spy on `katex.renderToString` still intercepts our calls.
  let html: string;
  // Bound sizes and macro expansion so one formula cannot draw huge boxes or
  // expand without limit. KaTeX caps only positive sizes, so negative ones are
  // checked on the parsed formula first.
  const settings: KatexOptions = {
    displayMode: display,
    throwOnError: false,
    maxSize: MAX_TEX_SIZE_EM,
    maxExpand: 500,
  };
  if (tex.length > MAX_TEX_CHARS || maxBraceDepth(tex) > MAX_TEX_BRACE_DEPTH) {
    html = texPlaceholder(tex, display);
  } else if (!texWithinBounds(katexMod, tex, settings)) {
    html = texPlaceholder(tex, display);
  } else {
    try {
      html = stripDirectionChars(katexMod.renderToString(tex, settings));
    } catch {
      // Non-parse failures (e.g. stack exhaustion) fall back to raw TeX.
      html = texPlaceholder(tex, display);
    }
  }
  if (katexCache.size >= KATEX_CACHE_MAX) {
    const firstKey = katexCache.keys().next().value;
    if (firstKey !== undefined) katexCache.delete(firstKey);
  }
  katexCache.set(key, html);
  return html;
}

// Ranges of the source string that belong to code (fenced blocks + inline
// spans) — math delimiters inside them must stay literal text.
function codeRanges(md: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  // Fenced blocks: an opening fence of ≥3 backticks/tildes closes at the
  // next line with the same char and at least the same run length. An
  // unterminated fence protects through EOF — matching how marked treats a
  // streaming-truncated fence.
  const lines = md.split("\n");
  let pos = 0;
  let openStart = -1;
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of lines) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (m) {
      const run = m[1];
      if (openStart < 0) {
        openStart = pos;
        fenceChar = run[0];
        fenceLen = run.length;
      } else if (run[0] === fenceChar && run.length >= fenceLen) {
        ranges.push([openStart, pos + line.length]);
        openStart = -1;
      }
    }
    pos += line.length + 1;
  }
  if (openStart >= 0) ranges.push([openStart, md.length]);
  // Inline code spans (`…`) outside the fenced ranges. Both lists are in
  // source order, so one forward pointer answers "inside a fence?".
  const fences = ranges.slice();
  let f = 0;
  const inFence = (i: number) => {
    while (f < fences.length && fences[f][1] <= i) f++;
    return f < fences.length && i >= fences[f][0];
  };
  const spanRe = /(`+)([^`]+?)\1(?!`)/g;
  let m: RegExpExecArray | null;
  while ((m = spanRe.exec(md)) !== null) {
    if (!inFence(m.index)) ranges.push([m.index, m.index + m[0].length]);
  }
  // Start-sorted and merged, so lookups can binary-search a disjoint list.
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const top = merged[merged.length - 1];
    if (top && r[0] < top[1]) top[1] = Math.max(top[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/** True when [s, e) overlaps any range in a start-sorted, non-overlapping list. */
function overlapsSorted(
  ranges: ReadonlyArray<readonly [number, number]>,
  s: number,
  e: number,
): boolean {
  // Last range starting before `e`; only it can overlap, the list being disjoint.
  let lo = 0;
  let hi = ranges.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid][0] < e) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return idx >= 0 && ranges[idx][1] > s;
}

// Replace math spans with placeholders, returning the rewritten source plus
// the extracted segments (indexed by placeholder number). Runs in roughly
// linear time so it can sit in front of the complexity check.
function extractMath(md: string): { text: string; segments: MathSegment[] } {
  const segments: MathSegment[] = [];
  // Strip any pre-existing sentinel chars so model output can't forge or
  // duplicate placeholders.
  const src = md.replace(/[\uE000\uE001]/g, "");
  // Cheap rejection — no `$` and no `\(`/`\[` means no math to extract.
  if (!/[$]|\\[([]/.test(src)) return { text: src, segments };

  const protectedRanges = codeRanges(src);

  interface Hit {
    start: number;
    end: number;
    tex: string;
    display: boolean;
  }
  // Accepted hits, kept start-sorted and disjoint across passes.
  let hits: Hit[] = [];
  const asRanges = () => hits.map((h) => [h.start, h.end] as const);
  const accept = (
    pass: Hit[],
    start: number,
    end: number,
    tex: string,
    display: boolean,
    prior: ReadonlyArray<readonly [number, number]>,
  ) => {
    if (overlapsSorted(protectedRanges, start, end)) return;
    // Skip anything overlapping an earlier (higher-priority) hit — e.g.
    // a `$…$` fragment inside an already-captured `$$…$$`.
    if (overlapsSorted(prior, start, end)) return;
    const trimmed = tex.trim();
    if (!trimmed) return;
    pass.push({ start, end, tex: trimmed, display });
  };
  const finishPass = (pass: Hit[]) => {
    if (pass.length) hits = hits.concat(pass).sort((a, b) => a.start - b.start);
  };
  // Delimited forms: the nearest closer after an opener ends the span (as a
  // lazy match would). An opener with no closer after it means no later
  // opener has one either, so the pass stops there.
  const collectDelimited = (open: string, close: string, display: boolean) => {
    const prior = asRanges();
    const pass: Hit[] = [];
    let from = 0;
    for (;;) {
      const start = src.indexOf(open, from);
      if (start < 0) break;
      const closeAt = src.indexOf(close, start + open.length + 1);
      if (closeAt < 0) break;
      const end = closeAt + close.length;
      accept(
        pass,
        start,
        end,
        src.slice(start + open.length, closeAt),
        display,
        prior,
      );
      from = end;
    }
    finishPass(pass);
  };
  // Order matters: display forms first so `$$…$$` isn't half-eaten by the
  // single-dollar matcher.
  collectDelimited("$$", "$$", true);
  collectDelimited("\\[", "\\]", true);
  collectDelimited("\\(", "\\)", false);
  // Inline `$…$` — pandoc's conservative dollar heuristic: the opening $
  // must be followed by a non-space char and not be escaped or glued to a
  // word/another $; the closing $ must follow a non-space char and must NOT
  // be followed by a digit (keeps "$5 and $10" as currency, not math).
  // Single-line only.
  {
    const prior = asRanges();
    const pass: Hit[] = [];
    const re = /(?<![\\$\w])\$(?!\s)([^$\n]*[^\s$])\$(?![\d$])/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      accept(pass, m.index, m.index + m[0].length, m[1], false, prior);
    }
    finishPass(pass);
  }

  let out = "";
  let last = 0;
  for (const h of hits) {
    out += src.slice(last, h.start);
    out += `${MATH_OPEN}${segments.length}${MATH_CLOSE}`;
    segments.push({
      tex: h.tex,
      display: h.display,
      raw: src.slice(h.start, h.end),
    });
    last = h.end;
  }
  out += src.slice(last);
  return { text: out, segments };
}

// Depth-first text-node collection that never descends into code — the
// extractor skipped code ranges, so placeholders can't legitimately appear
// there (and the sentinel strip above makes forgeries impossible); the guard
// stays cheap + explicit.
function collectTextNodes(node: Node, out: Text[]): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      out.push(child as Text);
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const tag = (child as Element).tagName;
      if (tag === "PRE" || tag === "CODE") continue;
      collectTextNodes(child, out);
    }
  }
}

// Indented code blocks are only known to the parser, so math can be taken out
// of one. Put the source text back; such a block loses its highlighting, whose
// spans may have split the placeholder.
function restoreMathInCode(
  root: HTMLElement | DocumentFragment,
  segments: MathSegment[],
): void {
  for (const selector of ["code", "pre"]) {
    for (const el of Array.from(root.querySelectorAll(selector))) {
      const text = el.textContent ?? "";
      if (!text.includes(MATH_OPEN)) continue;
      el.textContent = text.replace(
        MATH_TOKEN_RE,
        (token, i) => segments[Number(i)]?.raw ?? token,
      );
    }
  }
}

/**
 * Swap math placeholders (see `extractMath`) for rendered KaTeX markup.
 *
 * Exported for unit tests — production code should use `renderMarkdown`
 * which runs this automatically.
 */
function renderMathPlaceholders(
  root: HTMLElement | DocumentFragment,
  segments: MathSegment[],
): void {
  if (segments.length === 0) return;
  restoreMathInCode(root, segments);
  const textNodes: Text[] = [];
  collectTextNodes(root, textNodes);
  for (const node of textNodes) {
    const text = node.nodeValue ?? "";
    if (!text.includes(MATH_OPEN)) continue;
    const doc = node.ownerDocument ?? document;
    const frag = doc.createDocumentFragment();
    let last = 0;
    MATH_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MATH_TOKEN_RE.exec(text)) !== null) {
      if (m.index > last) {
        frag.appendChild(doc.createTextNode(text.slice(last, m.index)));
      }
      const seg = segments[Number(m[1])];
      if (seg) {
        // Trusted injection point — post-sanitize, but the HTML is
        // katex.renderToString output over a plain TeX string (see the
        // sanitizer note in the section header above).
        const host = doc.createElement("span");
        host.innerHTML = renderTex(seg.tex, seg.display);
        while (host.firstChild) frag.appendChild(host.firstChild);
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) {
      frag.appendChild(doc.createTextNode(text.slice(last)));
    }
    node.parentNode?.replaceChild(frag, node);
  }
}

/** Inputs past these limits render as escaped plain text instead of markdown. */
const MAX_MARKDOWN_CHARS = 200_000;
/** Nested containers (quotes and list markers) opened on one line. */
const MAX_CONTAINER_DEPTH = 50;
const MAX_LIST_INDENT = 200;
/**
 * Inline parse time grows with the square of the delimiters inside one text
 * block and linearly across blocks, so both are capped. "Delimiters" are the
 * emphasis/link openers (`*`, `_`, `~`, `[`); "openers" are the other costly
 * starts (`!`, backslash, `<`, backticks, `$`, bare `www.` / `://`).
 */
const MAX_INLINE_PER_BLOCK = 1_000;
const MAX_INLINE_TOTAL = 8_000;

/** Quote and list markers that open containers at the start of a line. */
function lineContainerDepth(line: string): { depth: number; indent: number } {
  let depth = 0;
  let i = 0;
  let indent = 0;
  for (;;) {
    const start = i;
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
    indent += i - start;
    if (i >= line.length) break;
    const c = line[i];
    const spaceAfter = (j: number) =>
      j >= line.length || line[j] === " " || line[j] === "\t";
    if (c === ">") {
      depth++;
      i++;
      continue;
    }
    if ((c === "-" || c === "*" || c === "+") && spaceAfter(i + 1)) {
      depth++;
      i++;
      continue;
    }
    if (c >= "0" && c <= "9") {
      let j = i;
      while (j < line.length && j - i < 9 && line[j] >= "0" && line[j] <= "9")
        j++;
      if ((line[j] === "." || line[j] === ")") && spaceAfter(j + 1)) {
        depth++;
        i = j + 1;
        continue;
      }
    }
    break;
  }
  return { depth, indent };
}

const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);

interface InlineCost {
  delimiters: number;
  openers: number;
}

/** Inline-parser cost of one text block; stops counting once past the cap. */
function inlineCost(text: string): InlineCost {
  const acc: InlineCost = { delimiters: 0, openers: 0 };
  for (
    let i = 0;
    i < text.length &&
    acc.delimiters <= MAX_INLINE_PER_BLOCK &&
    acc.openers <= MAX_INLINE_PER_BLOCK;
    i++
  ) {
    const c = text[i];
    if (c === "*" || c === "~" || c === "[") acc.delimiters++;
    // An underscore between two letters/digits (snake_case) can never open or
    // close emphasis, so it costs the parser nothing.
    else if (c === "_") {
      if (!(isWordChar(text[i - 1]) && isWordChar(text[i + 1])))
        acc.delimiters++;
    } else if (c === "!" || c === "\\" || c === "<" || c === "`" || c === "$") {
      acc.openers++;
    } else if (c === MATH_OPEN) {
      // An extracted math span costs what its two delimiters did.
      acc.openers += 2;
    } else if (c === "w" && text.startsWith("www.", i)) acc.openers++;
    else if (c === ":" && text.startsWith("://", i)) acc.openers++;
  }
  return acc;
}

/** Walk block tokens, costing only text the inline parser will process (code
 *  blocks and raw HTML are skipped). True once a block or the total is over. */
function inlineBudgetExceeded(tokens: Token[]): boolean {
  const total: InlineCost = { delimiters: 0, openers: 0 };
  const add = (text: string): boolean => {
    const c = inlineCost(text);
    total.delimiters += c.delimiters;
    total.openers += c.openers;
    return (
      c.delimiters > MAX_INLINE_PER_BLOCK ||
      c.openers > MAX_INLINE_PER_BLOCK ||
      total.delimiters > MAX_INLINE_TOTAL ||
      total.openers > MAX_INLINE_TOTAL
    );
  };
  const visit = (list: readonly Token[]): boolean => {
    for (const t of list) {
      switch (t.type) {
        case "code":
        case "html":
        case "space":
        case "hr":
        case "def":
          continue;
        case "table": {
          const tb = t as Tokens.Table;
          for (const cell of [...tb.header, ...tb.rows.flat()]) {
            if (add(cell.text)) return true;
          }
          continue;
        }
        case "list":
          if (visit((t as Tokens.List).items)) return true;
          continue;
        case "list_item":
        case "blockquote":
          if (visit((t as Tokens.ListItem | Tokens.Blockquote).tokens))
            return true;
          continue;
        default: {
          const text = (t as { text?: unknown }).text;
          if (typeof text === "string" && add(text)) return true;
        }
      }
    }
    return false;
  };
  return visit(tokens);
}

/** True when the prepared text is too deeply nested or costly to parse safely. */
function tooComplexForMarkdown(text: string): boolean {
  // Cheap line checks first: deep nesting is what makes block parsing slow.
  for (const line of text.split("\n")) {
    const { depth, indent } = lineContainerDepth(line);
    if (depth > MAX_CONTAINER_DEPTH || indent > MAX_LIST_INDENT) return true;
  }
  // Block structure from the same parser, so fenced code is never counted.
  let blocks: Token[];
  try {
    blocks = new marked.Lexer(marked.defaults).blockTokens(text, []);
  } catch {
    return true;
  }
  return inlineBudgetExceeded(blocks);
}

/** Escaped plain-text rendering used when markdown cannot be rendered. */
function plainTextHtml(md: string): string {
  return `<pre class="md-plain-fallback">${revealedHtml(md)}</pre>`;
}

interface PreparedMarkdown {
  /** Exactly the string handed to marked: line endings normalized, math extracted. */
  text: string;
  segments: MathSegment[];
}

/**
 * The one preprocessing step for rendering. The complexity check and the
 * parser both consume its output, so they always see the same text.
 */
function prepareMarkdown(md: string): PreparedMarkdown {
  const normalized = md.replace(/\r\n|\r/g, "\n");
  // SSR/test-environment guard: without a document the DOM post-passes
  // can't run, so math stays in place (placeholders would otherwise leak
  // into the output as raw sentinel chars).
  if (typeof document === "undefined")
    return { text: normalized, segments: [] };
  return extractMath(normalized);
}

/**
 * Render model markdown to sanitized HTML. Never throws: input that is too
 * large, too deeply nested, or that makes the parser fail is shown as
 * escaped plain text.
 */
export function renderMarkdown(md: string): string {
  if (!md) return "";
  if (md.length > MAX_MARKDOWN_CHARS) return plainTextHtml(md);
  try {
    const prepared = prepareMarkdown(md);
    if (tooComplexForMarkdown(prepared.text)) return plainTextHtml(md);
    return renderPrepared(prepared);
  } catch {
    return plainTextHtml(md);
  }
}

function renderPrepared({ text, segments }: PreparedMarkdown): string {
  const raw = marked.parse(text, { async: false }) as string;
  const sanitized = DOMPurify.sanitize(raw, PURIFY_CONFIG) as string;
  if (typeof document === "undefined") return sanitized;
  // Post-sanitize: parse the trusted HTML into a detached container, run
  // chip-ification + code-block chrome + math substitution, return the
  // serialized output. Building DOM nodes via document.createElement (not
  // innerHTML) keeps the first two XSS-safe; the math pass injects only
  // locally-generated KaTeX output (see section comment).
  const container = document.createElement("div");
  container.innerHTML = sanitized;
  chipifyCitations(container);
  revealHiddenInCode(container);
  revealDirectionInText(container);
  wrapCodeBlocks(container);
  renderMathPlaceholders(container, segments);
  return container.innerHTML;
}

/* ── User-message code rendering ─────────────────────────────────────────── */
//
// User bubbles are otherwise PLAIN text — a human typed them, with no markdown
// intent, so running the full marked pipeline would surprise them (a line that
// starts with `#` becoming an <h1>, `*foo*` italicizing, a `1.` list, etc.).
// But a user who PASTES code wants it to look like code: monospace, syntax
// highlight, a copy button. So we render ONLY two markdown constructs in user
// messages — fenced ``` blocks and inline `code` spans — and leave everything
// else as the literal text it was typed as (newlines preserved by the bubble's
// `white-space: pre-wrap`).
//
// `containsUserCode` lets the caller skip the whole machinery (and keep the
// cheap plain-text path) for the common case of a message with no code.

// A fenced block: opening fence of ≥3 backticks/tildes + optional info string,
// content, closing fence. Tolerates an UNTERMINATED trailing fence (a half-
// pasted block) by consuming to end-of-input — matching marked's behavior.
const USER_FENCE_RE =
  /(^|\n)([ \t]{0,3})(`{3,}|~{3,})([^\n`]*)\n([\s\S]*?)(?:\n\2?\3[ \t]*(?=\n|$)|$)/g;
// Inline code span: one or more backticks, non-greedy content, matching run.
const USER_INLINE_CODE_RE = /(`+)([^`]+?)\1(?!`)/g;

/** Cheap predicate — does this user text contain a fenced or inline code span? */
export function containsUserCode(text: string): boolean {
  if (!text) return false;
  // A fenced block needs ``` / ~~~ at a line start; an inline span needs a
  // backtick pair. Both require at least one backtick or tilde-run.
  if (/(^|\n)[ \t]{0,3}(`{3,}|~{3,})/.test(text)) return true;
  USER_INLINE_CODE_RE.lastIndex = 0;
  return USER_INLINE_CODE_RE.test(text);
}

// Render a single fenced block to a highlighted `<pre><code>` string via the
// SAME marked-highlight pipeline (so lazy grammar loading + theming apply),
// then wrap it in the standard code-block chrome.
function renderUserFence(marker: string, info: string, body: string): string {
  const lang = info.trim().split(/\s+/)[0] ?? "";
  // Build the minimal markdown for just this fence and reuse renderMarkdown so
  // we inherit highlight + DOMPurify + wrapCodeBlocks. Strip a single trailing
  // newline the splitter may have captured.
  // The user's own marker is kept: the body may hold ``` lines of its own.
  const fenceMd = marker + lang + "\n" + body.replace(/\n$/, "") + "\n" + marker;
  return renderMarkdown(fenceMd);
}

// Render inline `code` spans inside a prose segment, escaping everything else.
// Returns an HTML string with literal text escaped and spans wrapped in
// <code> (the inline-code chrome from chat.css).
function renderUserProse(text: string): string {
  let out = "";
  let last = 0;
  USER_INLINE_CODE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = USER_INLINE_CODE_RE.exec(text)) !== null) {
    if (m.index > last) out += revealedHtml(text.slice(last, m.index), "direction");
    out += "<code>" + revealedHtml(m[2]) + "</code>";
    last = m.index + m[0].length;
  }
  if (last < text.length) out += revealedHtml(text.slice(last), "direction");
  return out;
}

/**
 * Render a USER message: fenced + inline code get the code treatment, all
 * other text stays literal (escaped). Returns an HTML string suitable for
 * `dangerouslySetInnerHTML`. Prose newlines are preserved by the bubble's
 * `white-space: pre-wrap` (the wrapping element keeps that), so we do NOT
 * inject <br>. Callers should gate on `containsUserCode` first and fall back
 * to a plain text node when it returns false.
 *
 * Exported for unit tests.
 */
export function renderUserContent(md: string): string {
  if (!md) return "";
  if (typeof document === "undefined") {
    // No DOM (SSR/test) → can't run wrapCodeBlocks chrome; just escape so the
    // output is still safe and shows the literal source.
    return escapeHtml(md);
  }
  let out = "";
  let last = 0;
  USER_FENCE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = USER_FENCE_RE.exec(md)) !== null) {
    // m[1] is the leading "" or "\n" the fence regex consumed before the
    // fence — keep it as literal prose so spacing is preserved.
    const lead = m[1] ?? "";
    const proseEnd = m.index + lead.length;
    if (proseEnd > last) out += renderUserProse(md.slice(last, proseEnd));
    out += renderUserFence(m[3], m[4] ?? "", m[5] ?? "");
    last = m.index + m[0].length;
  }
  if (last < md.length) out += renderUserProse(md.slice(last));
  return out;
}
