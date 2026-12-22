// Typing and keys carry the app they go to, and their approval covers it.
import { describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() =>
  vi.fn(async (cmd: string, _args?: Record<string, unknown>) =>
    cmd === "mint_tool_approval" ? "token" : { ok: true },
  ),
);
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { api } from "../tauri-api";

describe("computer use input binding", () => {
  it("binds the target app into the approval for typing and keys", async () => {
    await api.agentCuType("hello", 4242);
    expect(invokeMock).toHaveBeenCalledWith(
      "mint_tool_approval",
      expect.objectContaining({ tool: "agent_cu_type", payload: { text: "4242|hello" } }),
    );
    expect(invokeMock).toHaveBeenCalledWith("agent_cu_type", {
      text: "hello",
      target: 4242,
      approval: "token",
    });
    invokeMock.mockClear();
    await api.agentCuKey("cmd+s", 77);
    expect(invokeMock).toHaveBeenCalledWith(
      "mint_tool_approval",
      expect.objectContaining({ tool: "agent_cu_key", payload: { text: "77|cmd+s" } }),
    );
    expect(invokeMock).toHaveBeenCalledWith("agent_cu_key", {
      keys: "cmd+s",
      target: 77,
      approval: "token",
    });
  });

  it("asks where pointer points land with whole numbers", async () => {
    invokeMock.mockClear();
    await api.agentCuPointOwners([[10.4, 20.6]]);
    expect(invokeMock).toHaveBeenCalledWith("agent_cu_point_owners", {
      points: [[10, 21]],
      drag: false,
    });
  });

  it("asks for a drag's whole path to be checked", async () => {
    invokeMock.mockClear();
    await api.agentCuPointOwners([[1, 2], [300, 400]], true);
    expect(invokeMock).toHaveBeenCalledWith("agent_cu_point_owners", {
      points: [[1, 2], [300, 400]],
      drag: true,
    });
  });
});
