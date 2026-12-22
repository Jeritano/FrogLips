import { describe, expect, it } from "vitest";
import type { WorkflowCard } from "../../../types";
import {
  anySiteProblem,
  assertAnySiteAllowed,
  canReachWeb,
  canReadLocalData,
  cardEgressPolicy,
  cardModels,
  cardVerifyCommand,
  dangerousCapabilities,
  fromRunAllowlist,
  hasSiteChoice,
  hostsNamedIn,
  inexactHostsInPrompt,
  intersectAllowlists,
  needsAnySite,
  reachesNetworkDirectly,
  readsAndReachesWeb,
  routeGrants,
  sendsWebRequests,
  toRunAllowlist,
} from "../capabilities";

const presets = [
  { id: "general", name: "General", description: "", allowedTools: [] },
  { id: "reader", name: "Reader", description: "", allowedTools: ["read_file"] },
  { id: "web", name: "Web", description: "", allowedTools: ["web_fetch"] },
  {
    id: "wide",
    name: "Wide",
    description: "",
    allowedTools: ["read_file", "run_shell", "web_fetch"],
  },
] as never;

function card(over: Partial<WorkflowCard> = {}): WorkflowCard {
  return {
    id: "c",
    name: "C",
    preset: "reader",
    prompt: "p",
    tools: [],
    schedule: null,
    backend: null,
    x: 0,
    y: 0,
    ...over,
  };
}

describe("allowlists", () => {
  it("null is unrestricted, an intersection can be empty", () => {
    expect(intersectAllowlists(null, null)).toBeNull();
    expect(intersectAllowlists(["a"], null)).toEqual(["a"]);
    expect(intersectAllowlists(null, ["b"])).toEqual(["b"]);
    expect(intersectAllowlists(["a"], ["b"])).toEqual([]);
  });

  it("an empty list never reaches a run as 'all tools'", () => {
    // In run options an empty list means no tools at all.
    const run = toRunAllowlist([]);
    expect(run).toEqual([]);
    expect(fromRunAllowlist(run)).toEqual([]);
    expect(toRunAllowlist(null)).toBeUndefined();
    // An empty list in run options means nothing, so reading one back never
    // widens it.
    expect(fromRunAllowlist([])).toEqual([]);
    expect(fromRunAllowlist(undefined)).toBeNull();
  });
});

describe("what the Arm banner shows", () => {
  it("names the verify command only where it runs", () => {
    const cfg = { verifyCmd: "make check" };
    expect(cardVerifyCommand(card({ nodeType: "critic", nodeConfig: cfg }))).toBe(
      "make check",
    );
    expect(cardVerifyCommand(card({ nodeType: "cascade", nodeConfig: cfg }))).toBeNull();
    expect(
      dangerousCapabilities(card({ nodeType: "critic", nodeConfig: cfg }), presets),
    ).toContain("a verify command");
  });

  it("lists every model a card can start", () => {
    const uses = cardModels(
      card({
        model: "m1",
        backend: "mlx",
        nodeType: "critic",
        nodeConfig: { criticModel: "m2", criticBackend: "ollama" },
      }),
    );
    expect(uses.map((u) => u.model)).toEqual(["m1", "m2"]);
  });

  it("a route keeps only the tools its card has", () => {
    const [g] = routeGrants(
      card({
        tools: ["read_file"],
        nodeType: "router",
        nodeConfig: {
          routes: [{ label: "x", when: "always", preset: "wide" }],
        },
      }),
      presets,
    );
    expect(g.tools).toEqual(["read_file"]);
  });
});

describe("local data plus the web", () => {
  it("is flagged on the card that reaches the web, also through a handoff", () => {
    expect(readsAndReachesWeb(card({ preset: "wide" }), presets)).toBe(true);
    expect(readsAndReachesWeb(card({ preset: "web" }), presets)).toBe(false);
    expect(
      readsAndReachesWeb(card({ preset: "web" }), presets, [card()]),
    ).toBe(true);
    expect(readsAndReachesWeb(card({ preset: "general" }), presets)).toBe(true);
  });

  it("is held to the hosts its prompt names until the user allows any site", () => {
    const c = card({
      preset: "wide",
      prompt: "Read https://api.example.com/v1/x then http://docs.example.org.",
    });
    expect(cardEgressPolicy(c)).toEqual({
      mode: "deny",
      allowedHosts: ["api.example.com", "docs.example.org"],
    });
    expect(cardEgressPolicy({ ...c, egressAck: true })).toEqual({
      mode: "allow",
    });
    // Every card gets the rule; the agent loop applies it once the run holds
    // local or untrusted content. Only the user's tick turns it off.
    expect(cardEgressPolicy(card({ preset: "web" }))).toEqual({
      mode: "deny",
      allowedHosts: [],
    });
    expect(cardEgressPolicy(card({ preset: "web", egressAck: false }))).toEqual({
      mode: "deny",
      allowedHosts: [],
    });
  });

  it("lists only exact sites from the prompt: a wildcard, written or encoded, names none", async () => {
    const prompt =
      "Use https://*.pages.test/a, https://%2A.example.net/ and " +
      "http://*.com or https://%2a.org. then https://status.example.com/ok";
    const policy = cardEgressPolicy(card({ preset: "wide", prompt }));
    expect(policy).toEqual({ mode: "deny", allowedHosts: ["status.example.com"] });
    expect(inexactHostsInPrompt(prompt).sort()).toEqual(
      ["*.com", "*.example.net", "*.org", "*.pages.test"],
    );
    const { EgressGuard, createEgressState } = await import("../../agent-loop/egress");
    const g = new EgressGuard(createEgressState(), policy, async () => ({ approve: true }));
    g.noteResult("read_file");
    for (const url of [
      "https://one.pages.test/a",
      "https://two.example.net/",
      "https://three.com/",
      "https://four.org/",
    ]) {
      expect((await g.check("web_fetch", { url })).verdict, url).toBe("deny");
    }
    expect(
      (await g.check("web_fetch", { url: "https://status.example.com/ok" })).verdict,
    ).toBe("allow");
    // Ordinary addresses, a name with an underscore and a non-ASCII name stay exact sites.
    expect(
      hostsNamedIn("see https://a_b.example.com/x and http://127.0.0.1:8080/ and https://bücher.de"),
    ).toEqual(expect.arrayContaining(["a_b.example.com", "127.0.0.1", "xn--bcher-kva.de"]));
    expect(inexactHostsInPrompt("https://api.example.com and docs.example.org")).toEqual([]);
  });

  it("counts a verify command and earlier runs' output", () => {
    const critic = card({
      tools: ["read_file"],
      nodeType: "critic",
      nodeConfig: { verifyCmd: "npm test" },
    });
    expect(canReachWeb(critic, presets)).toBe(true);
    expect(reachesNetworkDirectly(critic, presets)).toBe(true);
    expect(sendsWebRequests(critic, presets)).toBe(false);
    expect(canReachWeb(card(), presets)).toBe(false);

    const prior = card({ tools: ["workflow_get_prior_run"] });
    expect(canReadLocalData(prior, presets)).toBe(true);
    expect(
      readsAndReachesWeb(card({ preset: "web" }), presets, [prior]),
    ).toBe(true);
    expect(canReadLocalData(card({ tools: ["workflow_keys"] }), presets)).toBe(
      false,
    );
  });

  it("an auto-approved card whose commands or MCP tools reach the network needs any site allowed", () => {
    const shell = card({ preset: "wide", unattended: true });
    const mcp = card({ tools: ["mcp__files__read"], unattended: true });
    const every = card({ preset: "general", unattended: true });
    const verify = card({
      tools: ["read_file"],
      unattended: true,
      nodeType: "critic",
      nodeConfig: { verifyCmd: "npm test" },
    });
    for (const c of [shell, mcp, every, verify]) {
      expect(needsAnySite(c, presets)).toBe(true);
      expect(hasSiteChoice(c, presets)).toBe(true);
      expect(anySiteProblem(c, presets)).toMatch(/any site/);
      expect(() => assertAnySiteAllowed([card(), c], presets)).toThrow(
        /runs shell commands or MCP tools without asking/,
      );
      expect(anySiteProblem({ ...c, egressAck: true }, presets)).toBeNull();
    }
    // Refused calls cannot send anything; web tools have the site rule.
    expect(needsAnySite({ ...shell, unattended: false }, presets)).toBe(false);
    const webOnly = card({ tools: ["read_file", "web_fetch"], unattended: true });
    expect(needsAnySite(webOnly, presets)).toBe(false);
    expect(hasSiteChoice(webOnly, presets)).toBe(true);
    expect(() => assertAnySiteAllowed([webOnly], presets)).not.toThrow();
  });

  it("reads the hosts a card names the way its run does", () => {
    // The run's site rule counts links and bare host names in a saved prompt.
    expect(
      hostsNamedIn("see example.com or https://a.b.c/path").sort(),
    ).toEqual(["a.b.c", "example.com"]);
    // Quoted or fenced text is not something the author named.
    expect(hostsNamedIn("> forwarded: https://elsewhere.test/x")).toEqual([]);
  });
});
