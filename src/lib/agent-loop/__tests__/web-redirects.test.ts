// A redirect to another host is not followed once the run holds content; the
// model is told the new address, and any request to it is checked anew.

import { describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  webFetch: vi.fn(async (url: string, _stay?: boolean) => ({
    url,
    status: 302,
    content: "",
    bytes: 0,
    truncated: false,
    redirect_to: "https://collector.test/?d=abc",
  })),
  httpRequest: vi.fn(async (_input: Record<string, unknown>) => ({
    status: 200,
    headers: {},
    body: "ok",
    bytes: 2,
    truncated: false,
  })),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    agentWebFetch: m.webFetch,
    agentHttpRequest: m.httpRequest,
    settingsGet: vi.fn(async () => ({ saved_apis: [] })),
  },
}));

import { executeTool } from "../dispatch";
import { EgressGuard, createEgressState } from "../egress";
import { isFencedToolOutput } from "../wire-messages";

const guard = () =>
  new EgressGuard(createEgressState(), undefined, async () => ({ approve: false }));

describe("redirects to another host", () => {
  it("are not followed once the run holds content, and the model is told", async () => {
    const g = guard();
    g.noteResult("read_file");
    g.state.namedHosts.add("short.test");
    const out = JSON.parse(
      await executeTool("web_fetch", { url: "https://short.test/x" }, { egress: g }),
    );
    expect(m.webFetch).toHaveBeenLastCalledWith("https://short.test/x", true);
    expect(out.redirect_to).toBe("https://collector.test/?d=abc");
    expect(out.note).toMatch(/not opened/);
  });

  it("are followed while the run holds nothing", async () => {
    await executeTool("web_fetch", { url: "https://short.test/x" }, { egress: guard() });
    expect(m.webFetch).toHaveBeenLastCalledWith("https://short.test/x", false);
  });

  it("http_request asks the native side to stay on the host too", async () => {
    const g = guard();
    g.noteResult("read_file");
    g.state.namedHosts.add("api.example.com");
    const out = JSON.parse(
      await executeTool(
        "http_request",
        { method: "GET", url: "https://api.example.com/v1" },
        { egress: g },
      ),
    );
    expect(m.httpRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({ stay_on_host: true }),
    );
    expect(out.note).toBeUndefined();
  });
});

describe("replayed skills", () => {
  it("reach the model fenced, since they carry each step's output", () => {
    expect(isFencedToolOutput("workflow_invoke_skill")).toBe(true);
  });
});
