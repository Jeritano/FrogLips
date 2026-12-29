import { useState } from "react";
import {
  useSettingsFieldOptional,
  useUpdateSettingsOptional,
} from "../contexts/SettingsContext";
import { fullAccessOn } from "../lib/agent-loop/full-access";
import type { AgentFullAccess } from "../types";
import { ConfirmDialog } from "./ConfirmDialog";

type Access = "ask" | "project" | "everywhere";

interface Props {
  workspaceRoot: string | null;
}

const sameFolder = (a: string, b: string) =>
  a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** `saved` with this project (null = none chosen) set to `next`. Asking again
 *  in one project keeps Full access in the others. */
export function withAccess(
  saved: AgentFullAccess | null,
  workspaceRoot: string | null,
  next: Access,
): AgentFullAccess {
  const others = (saved?.projects ?? []).filter(
    (p) => !workspaceRoot || !sameFolder(p, workspaceRoot),
  );
  if (next === "everywhere") {
    return { everywhere: true, projects: saved?.projects ?? [] };
  }
  return {
    everywhere: false,
    projects:
      next === "project" && workspaceRoot ? [...others, workspaceRoot] : others,
  };
}

/**
 * Whether the agent asks before it acts, in the chat bar so it is always in
 * sight. The choice is saved, takes effect at once, also in a run that is
 * going, and only the person at this window makes it.
 */
export function AccessPicker({ workspaceRoot }: Props) {
  const saved = useSettingsFieldOptional((s) => s?.agent_full_access ?? null);
  const updateSettings = useUpdateSettingsOptional();
  const [asking, setAsking] = useState<Access | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const on = fullAccessOn(saved, workspaceRoot);
  const value: Access = !on ? "ask" : saved?.everywhere ? "everywhere" : "project";

  const save = async (next: Access) => {
    setAsking(null);
    setFailed(null);
    try {
      await updateSettings({
        agent_full_access: withAccess(saved, workspaceRoot, next),
      });
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <>
      <select
        data-testid="agent-access-select"
        className={`agent-preset-select${on ? " agent-access-full" : ""}`}
        aria-label="What the agent may do without asking"
        value={value}
        onChange={(e) => {
          const next = e.target.value as Access;
          if (next === "ask") void save(next);
          else setAsking(next);
        }}
        title={
          on
            ? "Full access: the agent works without asking. It still asks before it deletes for good, sends something out or spends money."
            : "The agent asks before it changes something. Reading and searching never ask."
        }
      >
        <option value="ask">Ask first</option>
        {(workspaceRoot || value === "project") && (
          <option value="project">Full access: this project</option>
        )}
        <option value="everywhere">Full access: everywhere</option>
      </select>
      {failed && (
        <span className="agent-status-pill agent-undo-failure" role="alert">
          Could not save: {failed}
        </span>
      )}
      {asking && (
        <ConfirmDialog
          ariaLabel="Turn on Full access"
          data-testid="agent-access-confirm"
          onDismiss={() => setAsking(null)}
          title={
            asking === "everywhere"
              ? "Turn on Full access everywhere?"
              : "Turn on Full access for this project?"
          }
          actions={
            <>
              <button
                className="agent-confirm-deny"
                onClick={() => setAsking(null)}
              >
                Cancel
              </button>
              <button
                data-testid="agent-access-confirm-yes"
                className="agent-confirm-allow"
                onClick={() => void save(asking)}
              >
                Turn on
              </button>
            </>
          }
        >
          <p>
            The agent and its helpers run commands and code, change files,
            install packages and open web pages without asking you.
          </p>
          <p>
            It still asks before it deletes for good, sends something out in
            your name (messages, posts, publishing, git push), spends money, or
            clicks and types in other apps. What <code>delete_path</code>{" "}
            removes goes to the Trash.
          </p>
          <p>
            <strong>The risk:</strong> a web page or file can trick a model into
            running something harmful, and Froglips cannot see what a program or
            script does once it runs, so one of those could delete or send
            something without asking. Your keys, passwords and protected
            settings stay blocked.
          </p>
          <p>
            It stays on until you change it back here. Every action is still in
            the audit log, and Stop still stops it.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
