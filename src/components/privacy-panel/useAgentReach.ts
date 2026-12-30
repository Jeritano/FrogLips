import { useState } from "react";
import { api } from "../../lib/tauri-api";
import type { SandboxStatus, WriteFolder } from "../../types";

/** Where the agent's tools can read and write now; `load` asks again. */
export function useAgentReach() {
  const [workspace, setWorkspace] = useState<string | null>(null);
  // The chosen folder when it cannot be reached (file tools are off then).
  const [workspaceUnavailable, setWorkspaceUnavailable] = useState<
    string | null
  >(null);
  // Shell sandbox state; null = not known (not asked yet, or the check failed).
  const [sandbox, setSandbox] = useState<SandboxStatus | null>(null);
  const [writeFolders, setWriteFolders] = useState<WriteFolder[]>([]);

  async function load() {
    try {
      const ws = await api.agentWorkspaceStatus();
      setWorkspace(ws.workspace_root);
      setWorkspaceUnavailable(ws.unavailable);
    } catch {
      setWorkspaceUnavailable(null);
      try {
        setWorkspace(await api.agentGetWorkspace());
      } catch {
        setWorkspace(null);
      }
    }
    try {
      setSandbox(await api.agentSandboxStatus());
    } catch {
      setSandbox(null);
    }
    try {
      setWriteFolders(
        (await api.agentWriteFoldersList()).filter((f) => !f.refused),
      );
    } catch {
      setWriteFolders([]);
    }
  }

  return { workspace, workspaceUnavailable, sandbox, writeFolders, load };
}

export type AgentReach = Omit<ReturnType<typeof useAgentReach>, "load">;
