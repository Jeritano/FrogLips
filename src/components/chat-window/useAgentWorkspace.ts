import { useEffect, useState } from "react";
import { logDiag } from "../../lib/diagnostics";
import { api } from "../../lib/tauri-api";
import type { ProjectPolicy } from "../../types";

/**
 * Chooses the folder the agent works in. The new folder comes back through the
 * workspace-changed event, like in every window.
 */
export function useWorkspaceChoice(workspaceRoot: string | null) {
  const [workspaceErr, setWorkspaceErr] = useState<string | null>(null);

  /** null = no folder: the agent is limited to the home folder. */
  async function setWorkspace(path: string | null) {
    setWorkspaceErr(null);
    try {
      await api.agentSetWorkspace(path);
    } catch (e) {
      setWorkspaceErr(String(e));
    }
  }

  async function chooseWorkspace() {
    setWorkspaceErr(null);
    let picked: string | null = null;
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const res = await open({
        directory: true,
        multiple: false,
        defaultPath: workspaceRoot ?? undefined,
        title: "Choose workspace root",
      });
      picked = Array.isArray(res) ? (res[0] ?? null) : res;
    } catch (e) {
      // Without the dialog plugin (a development build outside the app) there
      // is nothing to say. Any other error, a refused permission for example,
      // is shown.
      const msg = e instanceof Error ? e.message : String(e);
      const isPluginMissing =
        /plugin\s*(not\s*registered|missing)/i.test(msg) ||
        /command\s*(not\s*found|missing)/i.test(msg) ||
        /not\s*allowed\s*by\s*the\s*scope/i.test(msg);
      if (!isPluginMissing) {
        logDiag({
          level: "warn",
          source: "chat-window",
          message:
            "workspace dialog open() failed — falling back to typed entry",
          detail: e,
        });
        setWorkspaceErr(`Workspace picker unavailable: ${msg}`);
      }
      return;
    }
    // Closing the picker keeps the current folder.
    if (picked) await setWorkspace(picked);
  }

  return {
    workspaceErr,
    dismissWorkspaceErr: () => setWorkspaceErr(null),
    chooseWorkspace,
    clearWorkspace: () => void setWorkspace(null),
  };
}

/**
 * The policy file of the agent's folder (`.froglips/policy.json`), or null
 * without one. Read again when the folder changes and on each return to the
 * chat: the file may have been edited meanwhile.
 */
export function useProjectPolicy(
  workspaceRoot: string | null,
  active: boolean,
): ProjectPolicy | null {
  const [policy, setPolicy] = useState<ProjectPolicy | null>(null);
  useEffect(() => {
    if (!active) return;
    if (!workspaceRoot) {
      setPolicy(null);
      return;
    }
    let cancelled = false;
    api
      .policyLoad(workspaceRoot)
      .then((p) => {
        if (!cancelled) setPolicy(p ?? null);
      })
      .catch((err) => {
        if (!cancelled) setPolicy(null);
        // A missing file is no error, so this is one that could not be read or
        // parsed: logged, so the user can find out why it has no effect.
        logDiag({
          level: "warn",
          source: "chat-window",
          message: `policyLoad failed for ${workspaceRoot} — falling back to no project policy`,
          detail: err,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceRoot, active]);
  return policy;
}
