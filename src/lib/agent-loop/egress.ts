/* Once a run holds local, private or untrusted content, a request to a host
 * the user did not name needs that user's answer; with nobody to ask it is refused.
 * Once it holds local or private content, a named host asks too, except for the
 * exact address the user typed. Once it holds an answer the user typed for the
 * model, every request asks, and sites allowed earlier in the run ask again. */

import type { Message, MessageProvenance } from "../../types";
import { api } from "../tauri-api";
import { USER_PROFILE_LEAD } from "../user-profile";
import { REGISTRY_BY_NAME } from "./tool-registry";
import { isMcpToolName } from "./mcp-tools";
import { localAppUrl, personOnlyReason } from "./person-only";
import { canonicalHost, hostsIn, inexactHostsIn, isExactHost } from "./hosts";
import { holdsOutsideBlocks, holdsUntrustedMarker, splitUserText } from "./outside-text";
import { isPastedHost, userMessageHoldsPaste } from "./pasted-text";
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
  /** Full web addresses the user wrote. */
  namedUrls: Set<string>;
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
/** Tools whose request is the address and nothing else. */
const ADDRESS_ONLY: ReadonlySet<string> = new Set(["web_fetch", "browser_navigate"]);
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

/** Code blocks and quoted lines are material the user is showing, not asking for. */
function withoutCodeAndQuotes(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/^\s*>.*$/gm, " ");
}

/**
 * The part of a user message the user wrote, or null when its file and data
 * markers do not pair up (then nothing in it can be shown to be typed).
 */
function userWrittenText(text: string): string | null {
  const parts = splitUserText(text);
  return parts.intact ? withoutCodeAndQuotes(parts.typed) : null;
}

/** True when a host in this message (its typed part is `typed`) came from
 *  pasted or attached text. */
function outsideHost(
  host: string,
  provenance: MessageProvenance | undefined,
  typed: string,
): boolean {
  return (
    provenance?.allOutside === true ||
    (provenance?.outsideHosts ?? []).includes(host) ||
    isPastedHost(host, typed)
  );
}

/**
 * Hosts the user wrote in `text`, either in a link or on their own. Hosts that
 * appeared inside pasted or attached text do not count; `provenance` is the
 * record stored with the message when it was sent.
 */
export function hostsNamedIn(
  text: string,
  savedPrompt = false,
  provenance?: MessageProvenance,
): string[] {
  const own = userWrittenText(text);
  if (own == null) return [];
  const hosts = hostsIn(own);
  return savedPrompt ? hosts : hosts.filter((h) => !outsideHost(h, provenance, own));
}

/** Link hosts in what the user wrote in `text` that name no exact site (such
 *  as a wildcard), so they are never treated as named. */
export function inexactHostsNamedIn(text: string): string[] {
  const own = userWrittenText(text);
  return own == null ? [] : inexactHostsIn(own);
}

const TYPED_LINK = /https?:\/\/[^\s<>"'`)\]]+/gi;
/** Sentence punctuation right after a link usually ends the sentence. */
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

/** Web addresses the user wrote in full, in the form `URL.href` gives. */
function urlsNamedIn(
  text: string,
  savedPrompt: boolean,
  provenance: MessageProvenance | undefined,
): string[] {
  const own = userWrittenText(text);
  if (own == null) return [];
  const out: string[] = [];
  for (const typed of own.match(TYPED_LINK) ?? []) {
    const bare = typed.replace(TRAILING_PUNCTUATION, "");
    for (const raw of bare === typed ? [typed] : [bare, typed]) {
      try {
        const u = new URL(raw);
        const host = canonicalHost(u.hostname);
        if (savedPrompt || !outsideHost(host, provenance, own)) out.push(u.href);
      } catch {
        /* not a usable address */
      }
    }
  }
  return out;
}

/* ── State ── */

export function createEgressState(): EgressState {
  return {
    carries: new Set(),
    namedHosts: new Set(),
    namedUrls: new Set(),
    approved: new Set(),
  };
}

/** Record a message the user sent. Only this can name a host; pasted text in
 *  it counts as outside content. A `savedPrompt` (a Flow card's own prompt,
 *  reviewed when the card is armed) is judged the same in every app session.
 *  `provenance` is what the message held when it was sent. */
export function noteUserText(
  state: EgressState,
  text: string,
  savedPrompt = false,
  provenance?: MessageProvenance,
): void {
  for (const h of hostsNamedIn(text, savedPrompt, provenance)) {
    state.namedHosts.add(h);
  }
  for (const u of urlsNamedIn(text, savedPrompt, provenance)) {
    state.namedUrls.add(u);
  }
  // Pasted text, dropped or picked files and fenced data may be the user's
  // own data as well as outside text.
  if (!savedPrompt && userMessageHoldsPaste(text, provenance)) {
    noteOrigins(state, LOCAL_AND_OUTSIDE);
  }
  if (holdsOutsideBlocks(text)) noteOrigins(state, LOCAL_AND_OUTSIDE);
}

export function noteContent(state: EgressState, origin: ContentOrigin): void {
  if (origin !== "none") state.carries.add(origin);
}

/** What calling `name` brings into the run. Unknown tools count as untrusted. */
export function contentOriginOf(name: string): ContentOrigin {
  if (isMcpToolName(name)) return "untrusted";
  return REGISTRY_BY_NAME.get(name)?.contentOrigin ?? "untrusted";
}

/** Tools that return what a saved API sends back to the user's own key. */
const SIGNED_IN: ReadonlySet<string> = new Set(["call_api"]);

/** Tools whose output comes only from the open web, never from this Mac or
 *  an account of the user's. */
const WEB_ONLY: ReadonlySet<string> = new Set([
  ...[...SENDS_REQUESTS].filter((n) => !SIGNED_IN.has(n)),
  "browser_click",
  "browser_fill",
  "browser_screenshot",
  "browser_get_text",
]);

type Carried = Exclude<ContentOrigin, "none">;
const LOCAL_AND_OUTSIDE: readonly Carried[] = ["local", "untrusted"];
const PRIVATE_AND_OUTSIDE: readonly Carried[] = ["private", "untrusted"];

/**
 * Every kind of content calling `name` can bring in. Outside content from a
 * tool that also reaches this Mac (commands, code, MCP servers, subagents,
 * unknown tools) may hold local data as well.
 */
function contentOriginsOf(name: string | undefined): readonly Carried[] {
  if (!name) return LOCAL_AND_OUTSIDE;
  if (SIGNED_IN.has(name)) return PRIVATE_AND_OUTSIDE;
  const origin = contentOriginOf(name);
  if (origin === "none") return [];
  if (origin === "untrusted" && !WEB_ONLY.has(name)) return LOCAL_AND_OUTSIDE;
  return [origin];
}

/** True for a page load from a web app on this Mac, whose pages may show the
 *  user's own data. */
function loadsLocalApp(name: string, args: Record<string, unknown>): boolean {
  return personOnlyReason(name, args) === "local-app";
}

/** The arguments of a stored call; what cannot be read counts as none. */
function storedArgs(raw: Record<string, unknown> | string): Record<string, unknown> {
  if (typeof raw !== "string") return raw ?? {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function noteOrigins(state: EgressState, origins: readonly Carried[]): void {
  for (const o of origins) state.carries.add(o);
}

const MEMORY_MARKER = /<recalled_memories\b/i;

/**
 * What each conversation had taken in when its last run ended. Tool rows are
 * not kept in a reloaded conversation, so the messages alone cannot tell.
 */
const conversationContent = new Map<
  number,
  {
    answers: number;
    carries: EgressState["carries"];
    namedHosts: Set<string>;
    namedUrls: Set<string>;
  }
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
 * results, fenced data, dropped or pasted text, recalled memories, the user's
 * profile and pictures count as content, and so do earlier answers this app
 * session has no record of. Hosts count as named when they are in the latest
 * user message or were named in an earlier run of this conversation this app
 * session; older history cannot show what was typed and what was pasted.
 * With `savedPrompt`, the latest user message is a saved prompt and the paste
 * record does not apply to it.
 */
export function openEgressState(
  opts: Pick<AgentRunOptions, "egressState" | "conversationId">,
  messages: readonly Message[],
  { savedPrompt = false }: { savedPrompt?: boolean } = {},
): EgressState {
  const state = opts.egressState ?? createEgressState();
  const fresh = !opts.egressState;
  const known =
    fresh && opts.conversationId !== 0
      ? conversationContent.get(opts.conversationId)
      : undefined;
  let latestUser = -1;
  messages.forEach((m, i) => {
    if (m.role === "user") latestUser = i;
  });
  messages.forEach((m, i) => {
    const text = m.content ?? "";
    // A tool row counts as what its tool can bring in; a row with no tool
    // name, files, pictures and fenced data may all hold local data.
    if (m.role === "tool") noteOrigins(state, contentOriginsOf(m.tool_name));
    if (m.tool_calls?.length) state.carries.add("untrusted");
    if (m.tool_calls?.some((c) => loadsLocalApp(c.function.name, storedArgs(c.function.arguments)))) {
      state.carries.add("local");
    }
    if (m.images?.length || holdsUntrustedMarker(text)) {
      noteOrigins(state, LOCAL_AND_OUTSIDE);
    }
    if (MEMORY_MARKER.test(text)) state.carries.add("private");
    if (m.role === "system" && text.startsWith(USER_PROFILE_LEAD)) {
      state.carries.add("private");
    }
    if (m.role === "tool" && m.tool_name === ASK_USER_TOOL) {
      state.carries.add("answer");
    }
    if (m.role === "user" && !savedPrompt && userMessageHoldsPaste(text, m.provenance)) {
      noteOrigins(state, LOCAL_AND_OUTSIDE);
    }
    // A row from an imported backup is outside content, whatever its role.
    if (m.provenance?.imported === true) noteOrigins(state, LOCAL_AND_OUTSIDE);
    if (fresh && i === latestUser) {
      noteUserText(state, text, savedPrompt, m.provenance);
    }
  });
  if (known) {
    for (const h of known.namedHosts) state.namedHosts.add(h);
    for (const u of known.namedUrls) state.namedUrls.add(u);
  }
  const answers = countAnswers(messages);
  if (fresh && answers > 0) {
    if (known && known.answers >= answers) {
      for (const c of known.carries) state.carries.add(c);
    } else {
      // Earlier answers this app session has no record of may quote files.
      noteOrigins(state, LOCAL_AND_OUTSIDE);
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
  if (conversationId === 0) return;
  conversationContent.set(conversationId, {
    answers: countAnswers(messages),
    carries: new Set(state.carries),
    namedHosts: new Set(state.namedHosts),
    namedUrls: new Set(state.namedUrls),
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
      // `about:` pages load nothing from anywhere.
      if (u.protocol === "about:") return null;
      const host = canonicalHost(u.hostname);
      if (host && (u.protocol === "http:" || u.protocol === "https:")) {
        return { key: host, host, url: raw };
      }
      // A page carried in the address itself (data:, blob:, …) can load
      // anything from anywhere once opened.
      return {
        key: `?${raw}`,
        host: `a ${u.protocol} page that can contact any site`,
        url: raw,
      };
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
    case "browser_click":
    case "browser_fill": {
      let page: string | null;
      try {
        page = await api.agentBrowserPage();
      } catch {
        return fromUrl("");
      }
      // No page, or one of a web app on this Mac: nothing leaves.
      if (!page || localAppUrl(page)) return null;
      const target = fromUrl(page);
      // The page moves around its own site, so only the site is named.
      return target && target.key === target.host
        ? { ...target, url: `${new URL(page).origin}/` }
        : target;
    }
    default:
      return null;
  }
}

/** True when `list` names `host` exactly. Listed hosts come from text (a Flow
 *  card's prompt), so an entry is never read as a pattern. */
function hostListed(host: string, list: readonly string[] | undefined): boolean {
  return (list ?? []).some((entry) => {
    const e = canonicalHost(entry.trim());
    return isExactHost(e) && e === host;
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
    /** The rule in force; a function when the user can change it mid-run. */
    private readonly rule: EgressPolicy | undefined | (() => EgressPolicy | undefined),
    private readonly confirm: AgentRunOptions["requestConfirmation"],
  ) {}

  get policy(): EgressPolicy | undefined {
    return typeof this.rule === "function" ? this.rule() : this.rule;
  }

  /**
   * True when a request to a host nobody cleared would need an answer, so a
   * redirect to another host must come back as a new request instead.
   */
  staysOnHost(): boolean {
    return this.policy?.mode !== "allow" && this.state.carries.size > 0;
  }

  /** Record what a finished call brought into the run. An answer the user
   *  typed takes back every site allowed for the run so far. */
  noteResult(name: string, args: Record<string, unknown> = {}): void {
    noteOrigins(this.state, contentOriginsOf(name));
    if (loadsLocalApp(name, args)) noteOrigins(this.state, LOCAL_AND_OUTSIDE);
    if (name === ASK_USER_TOOL) {
      this.state.carries.add("answer");
      this.state.approved.clear();
      this.#once.clear();
    }
  }

  /**
   * True when the user's own words cover this request. A host the user named
   * is free while the run holds only outside content. Once it holds local or
   * private content, only a page load of the exact address the user typed (or
   * the bare front page of a named host) is, since it can carry nothing from
   * the run. Once it holds an answer, nothing is.
   */
  #namedByUser(name: string, target: EgressTarget): boolean {
    const c = this.state.carries;
    if (c.has("answer") || !this.state.namedHosts.has(target.host)) return false;
    if (!c.has("local") && !c.has("private")) return true;
    // Tools that send more than the address (method, headers, body) ask.
    if (!ADDRESS_ONLY.has(name)) return false;
    let u: URL;
    try {
      u = new URL(target.url);
    } catch {
      return false;
    }
    // Only an address already in its one spelling (canonicalWebUrl) is judged
    // here; any other spelling could be read differently where it is sent.
    if (target.url !== u.href) return false;
    if (this.state.namedUrls.has(u.href)) return true;
    // The bare front page, over https on the usual port or at an origin the
    // user typed: scheme and port choices carry nothing either. Spelling
    // choices (an empty query or fragment, a trailing dot) are not bare.
    const frontPage =
      u.href === `${u.origin}/` && !u.hostname.endsWith(".");
    if (!frontPage) return false;
    if (u.protocol === "https:" && u.port === "") return true;
    for (const named of this.state.namedUrls) {
      try {
        if (new URL(named).origin === u.origin) return true;
      } catch {
        /* not a usable address */
      }
    }
    return false;
  }

  async check(
    name: string,
    args: Record<string, unknown>,
  ): Promise<EgressVerdict> {
    const target = await egressTarget(name, args);
    // A web app on this Mac is asked about on every call, with its full
    // address, by the approval step (person-only.ts), and nothing leaves.
    if (this.policy?.mode !== "deny" && loadsLocalApp(name, args)) {
      return { verdict: "allow" };
    }
    if (
      !target ||
      this.policy?.mode === "allow" ||
      this.state.carries.size === 0 ||
      this.#namedByUser(name, target) ||
      this.state.approved.has(target.key) ||
      // Hosts the run's owner listed in advance (a Flow card's own prompt).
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
    // Asked from inside a tool (a replayed skill step): choices that last for
    // the run are made by the run's own approval step, so none are offered.
    const accepted = this.accept(
      name,
      v.target,
      await this.confirm(name, args, risk, {
        egress: v.target,
        offersRunChoices: false,
      }),
    );
    if (accepted.ok) this.#once.delete(once);
    return accepted;
  }
}

function refusal(target: EgressTarget): string {
  return (
    `Request to ${target.host} refused. This run already holds local, private or untrusted content, ` +
    `the request was not cleared for this run, and nobody is here to approve it. ` +
    `Finish with what you have and tell the user which address you wanted to open: ${target.url} ` +
    `(for a Flow card, the user can name the site in the card's prompt or let the card contact any site)`
  );
}
