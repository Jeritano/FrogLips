import { describe, expect, it } from "vitest";
import type { WorkflowCard } from "../../../types";
import {
  canReachWeb,
  canReadLocalData,
  cardEgressPolicy,
  cardModels,
  cardVerifyCommand,
  dangerousCapabilities,
  fromRunAllowlist,
  hostsNamedIn,
  intersectAllowlists,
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
    const run = toRunAllowlist([]);
    expect(run).toHaveLength(1);
    expect(fromRunAllowlist(run)).toEqual(run);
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

  it("reads hosts only from real URLs", () => {
    expect(hostsNamedIn("see example.com or https://a.b.c/path")).toEqual([
      "a.b.c",
    ]);
  });
});
