/* Once a run holds local, private or untrusted content, a request to a host
 * the user did not name needs that user's answer; with nobody to ask it is refused.
 * Once it holds an answer the user typed for the model, every request asks. */

import type { Message } from "../../types";
import { api } from "../tauri-api";
import { REGISTRY_BY_NAME } from "./tool-registry";
import { isMcpToolName } from "./mcp-tools";
import type { AgentRunOptions, ConfirmDecision, Risk } from "./types";

/**
 * Where the content a tool brings into the run comes from. "none" means the
 * result holds nothing but the outcome of what was asked.
 */
export type ContentOrigin = "none" | "local" | "private" | "untrusted";

export interface EgressPolicy {
  mode: "ask" | "deny" | "allow";
  allowedHosts?: string[];
}

export interface EgressState {
  /** Kinds of content the run has taken in so far; "answer" = text the user
   *  typed in reply to a question the model asked. */
  carries: Set<Exclude<ContentOrigin, "none"> | "answer">;
  /** Hosts that appear in text the user wrote. */
  namedHosts: Set<string>;
  /** Destinations the user allowed for the rest of the run. */
  approved: Set<string>;
}

/** One outbound request, as shown to the user. */
export interface EgressTarget {
  /** What "allow this site for this run" is stored under. */
  key: string;
  /** Host name, or the saved API's name when its address is not known. */
  host: string;
  /** Full address, never shortened. */
  url: string;
}

const SEARCH_HOST = "html.duckduckgo.com";
const ASK_USER_TOOL = "ask_user";

/** Tools that send a request to an address taken from their arguments. */
export const SENDS_REQUESTS: ReadonlySet<string> = new Set([
  "web_fetch",
  "web_search",
  "http_request",
  "call_api",
  "browser_navigate",
]);

/* ── Hosts named by the user ── */

/** File names such as `main.rs` or `notes.md` look like hosts but are not. */
const FILE_LIKE_ENDINGS = new Set(
  "rs py sh md pl cc so zip mov ps mk ml mm tf vi pm am app la st do in js ts go java json txt csv log html css toml yaml yml lock cfg ini pdf doc docx png jpg svg".split(
    " ",
  ),
);

function canonicalHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^www\./, "");
}

/** Cut from the first `open` to the last `close`, or to the end without one. */
function cutBlock(text: string, open: RegExp, close: RegExp): string {
  const start = text.search(open);
  if (start < 0) return text;
  const closers = [...text.slice(start).matchAll(close)];
  const last = closers[closers.length - 1];
  const tail = last ? text.slice(start + last.index + last[0].length) : "";
  return `${text.slice(0, start)} ${tail}`;
}

/**
 * Remove the parts of a user message the user did not write: fenced data,
 * dropped files, code blocks and quotes.
 */
function userWrittenText(text: string): string {
  let out = cutBlock(
    text,
    /<\s*untrusted-data\b/i,
    /<\s*\/\s*untrusted-data\b[^>]*>/gi,
  );
  out = cutBlock(out, /^--- file: /m, /^--- end file ---$/gm);
  return out
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/^\s*>.*$/gm, " ");
}

/** Hosts written out in `text`, either in a link or on their own. */
export function hostsNamedIn(text: string): string[] {
  const written = userWrittenText(text);
  const out = new Set<string>();
  const rest = written.replace(/https?:\/\/[^\s<>"'`)\]]+/gi, (raw) => {
    try {
      out.add(canonicalHost(new URL(raw).hostname));
    } catch {
      /* not a usable address */
    }
    return " ";
  });
  const bare =
    /(?<![\w@./~-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+([a-z]{2,24}))(?![\w-])(?!\.[a-z])/gi;
  for (const m of rest.matchAll(bare)) {
    if (!FILE_LIKE_ENDINGS.has(m[2].toLowerCase())) {
      out.add(canonicalHost(m[1]));
    }
  }
  return [...out];
}

/* ── State ── */

export function createEgressState(): EgressState {
  return { carries: new Set(), namedHosts: new Set(), approved: new Set() };
}

/** Record text the user wrote. Only this can name a host. */
export function noteUserText(state: EgressState, text: string): void {
  for (const h of hostsNamedIn(text)) state.namedHosts.add(h);
}

export function noteContent(state: EgressState, origin: ContentOrigin): void {
  if (origin !== "none") state.carries.add(origin);
}

/** What calling `name` brings into the run. Unknown tools count as untrusted. */
export function contentOriginOf(name: string): ContentOrigin {
  if (isMcpToolName(name)) return "untrusted";
  return REGISTRY_BY_NAME.get(name)?.contentOrigin ?? "untrusted";
}

/** Markers the app puts around content that did not come from the user. */
const UNTRUSTED_MARKER =
  /<\s*untrusted-data\b|^--- file: |\bUNTRUSTED CONTENT\b/im;
const MEMORY_MARKER = /<recalled_memories\b/i;

/**
 * What each conversation had taken in when its last run ended. Tool rows are
 * not kept in a reloaded conversation, so the messages alone cannot tell.
 */
const conversationContent = new Map<
  number,
  { answers: number; carries: EgressState["carries"] }
>();

function countAnswers(messages: readonly Message[]): number {
  return messages.filter(
    (m) => m.role === "assistant" && !m.tool_calls?.length,
  ).length;
}

/**
 * The state a run starts with. A subagent or Flow card helper gets its
 * parent's object, and its messages name no hosts because a model wrote them.
 * Otherwise the state is built from the incoming messages: earlier tool
 * results, fenced data, dropped files, recalled memories and pictures count as
 * content, and so do earlier answers this app session has no record of.
 */
export function openEgressState(
  opts: Pick<AgentRunOptions, "egressState" | "conversationId">,
  messages: readonly Message[],
): EgressState {
  const state = opts.egressState ?? createEgressState();
  for (const m of messages) {
    const text = m.content ?? "";
    if (
      m.role === "tool" ||
      m.tool_calls?.length ||
      m.images?.length ||
      UNTRUSTED_MARKER.test(text)
    ) {
      state.carries.add("untrusted");
    }
    if (MEMORY_MARKER.test(text)) state.carries.add("private");
    if (m.role === "tool" && m.tool_name === ASK_USER_TOOL) {
      state.carries.add("answer");
    }
    if (!opts.egressState && m.role === "user") noteUserText(state, text);
  }
  const answers = countAnswers(messages);
  if (!opts.egressState && answers > 0) {
    const known = conversationContent.get(opts.conversationId);
    if (known && known.answers >= answers) {
      for (const c of known.carries) state.carries.add(c);
    } else {
      state.carries.add("untrusted");
    }
  }
  return state;
}

/** Record what a conversation holds once a run in it has ended. */
export function rememberConversationContent(
  conversationId: number,
  messages: readonly Message[],
  state: EgressState,
): void {
  conversationContent.set(conversationId, {
    answers: countAnswers(messages),
    carries: new Set(state.carries),
  });
}

/* ── Destinations ── */

/** Base address of a saved API, looked up the way the native side does it. */
async function savedApiBase(name: string): Promise<string | null> {
  try {
    const { saved_apis } = await api.settingsGet();
    const hit = (saved_apis ?? []).find(
      (a) => a.id === name || a.name.toLowerCase() === name.toLowerCase(),
    );
    return hit?.base_url ?? null;
  } catch {
    return null;
  }
}

/**
 * Where a call sends a request, or null for tools that send none. An address
 * that cannot be read is treated as an unknown host.
 */
export async function egressTarget(
  name: string,
  args: Record<string, unknown>,
): Promise<EgressTarget | null> {
  const fromUrl = (raw: string): EgressTarget | null => {
    try {
      const u = new URL(raw);
      if (u.protocol === "data:" || u.protocol === "about:") return null;
      const host = canonicalHost(u.hostname);
      if (host) return { key: host, host, url: raw };
    } catch {
      /* fall through */
    }
    return { key: `?${raw}`, host: "an address that could not be read", url: raw };
  };
  switch (name) {
    case "web_fetch":
    case "http_request":
    case "browser_navigate":
      return fromUrl(String(args.url ?? ""));
    case "web_search": {
      const q = encodeURIComponent(String(args.query ?? ""));
      return fromUrl(`https://${SEARCH_HOST}/html/?q=${q}`);
    }
    case "call_api": {
      const apiName = String(args.api ?? "");
      const path = String(args.path ?? "").replace(/^\/+/, "");
      const query =
        args.query && typeof args.query === "object"
          ? Object.entries(args.query as Record<string, unknown>)
              .map(
                ([k, v]) =>
                  `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`,
              )
              .join("&")
          : "";
      const tail = `/${path}${query ? `${path.includes("?") ? "&" : "?"}${query}` : ""}`;
      const base = await savedApiBase(apiName);
      const full = base ? fromUrl(`${base.replace(/\/+$/, "")}${tail}`) : null;
      return (
        full ?? {
          key: `api:${apiName.toLowerCase()}`,
          host: `saved API "${apiName}"`,
          url: `${apiName}: ${tail}`,
        }
      );
    }
    default:
      return null;
  }
}

function hostListed(host: string, list: readonly string[] | undefined): boolean {
  return (list ?? []).some((entry) => {
    const e = entry.trim().toLowerCase();
    if (e.startsWith("*.")) {
      const base = e.slice(2);
      return host === canonicalHost(base) || host.endsWith(`.${base}`);
    }
    return canonicalHost(e) === host;
  });
}

/* ── Guard ── */

export type EgressVerdict =
  | { verdict: "allow" }
  | { verdict: "ask"; target: EgressTarget }
  | { verdict: "deny"; target: EgressTarget; message: string };

export type EgressAuthorization =
  | { ok: true }
  | { ok: false; kind: "egress_blocked"; message: string };

const ONCE_SEPARATOR = "\u0000";

/** Applies the rule for one run (or one subagent) over the shared state. */
export class EgressGuard {
  /** Single requests already approved but not yet sent. */
  #once = new Set<string>();

  constructor(
    readonly state: EgressState,
    readonly policy: EgressPolicy | undefined,
    private readonly confirm: AgentRunOptions["requestConfirmation"],
  ) {}

  /** Record what a finished call brought into the run. */
  noteResult(name: string): void {
    noteContent(this.state, contentOriginOf(name));
    if (name === ASK_USER_TOOL) this.state.carries.add("answer");
  }

  async check(
    name: string,
    args: Record<string, unknown>,
  ): Promise<EgressVerdict> {
    const target = await egressTarget(name, args);
    if (
      !target ||
      this.policy?.mode === "allow" ||
      this.state.carries.size === 0 ||
      // Once the run holds an answer the user typed, a named host is no
      // longer a reason to skip asking.
      (!this.state.carries.has("answer") &&
        this.state.namedHosts.has(target.host)) ||
      this.state.approved.has(target.key) ||
      hostListed(target.host, this.policy?.allowedHosts)
    ) {
      return { verdict: "allow" };
    }
    if (this.policy?.mode === "deny") {
      return { verdict: "deny", target, message: refusal(target) };
    }
    return { verdict: "ask", target };
  }

  /**
   * Clear several calls that run at the same time. All of them were written
   * before any of their results arrived, so they are judged together. False =
   * at least one needs an answer; nothing is cleared then.
   */
  async clearBatch(
    calls: readonly { name: string; args: Record<string, unknown> }[],
  ): Promise<boolean> {
    const targets = await Promise.all(
      calls.map(async (c) => ({
        ok: (await this.check(c.name, c.args)).verdict === "allow",
        name: c.name,
        target: await egressTarget(c.name, c.args),
      })),
    );
    if (!targets.every((t) => t.ok)) return false;
    for (const { name, target } of targets) {
      if (target) this.#once.add(name + ONCE_SEPARATOR + target.url);
    }
    return true;
  }

  /**
   * Take the user's answer for a request. Only an answer a person gave counts:
   * a callback that approves everything does not.
   */
  accept(
    name: string,
    target: EgressTarget,
    decision: ConfirmDecision,
  ): EgressAuthorization {
    if (!decision.approve) {
      return {
        ok: false,
        kind: "egress_blocked",
        message: `The request to ${target.host} was not approved.`,
      };
    }
    if (decision.reason !== "user_allow") {
      return { ok: false, kind: "egress_blocked", message: refusal(target) };
    }
    if (decision.allowHost) this.state.approved.add(target.key);
    else this.#once.add(name + ONCE_SEPARATOR + target.url);
    return { ok: true };
  }

  /** Called right before a tool runs. Asks if nobody has answered yet. */
  async authorize(
    name: string,
    args: Record<string, unknown>,
    risk: Risk = "normal",
  ): Promise<EgressAuthorization> {
    const v = await this.check(name, args);
    if (v.verdict === "allow") return { ok: true };
    if (v.verdict === "deny") {
      return { ok: false, kind: "egress_blocked", message: v.message };
    }
    const once = name + ONCE_SEPARATOR + v.target.url;
    if (this.#once.delete(once)) return { ok: true };
    const accepted = this.accept(
      name,
      v.target,
      await this.confirm(name, args, risk, { egress: v.target }),
    );
    if (accepted.ok) this.#once.delete(once);
    return accepted;
  }
}

function refusal(target: EgressTarget): string {
  return (
    `Request to ${target.host} refused. This run already holds local, private or untrusted content, ` +
    `the request was not cleared for this run, and nobody is here to approve it. ` +
    `Finish with what you have and tell the user which address you wanted to open: ${target.url}`
  );
}
