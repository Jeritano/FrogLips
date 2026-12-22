import { useEffect, useState } from "react";
import { api } from "../lib/tauri-api";
import type { WriteFolder } from "../types";

/**
 * "Folders commands may write to": folders outside the workspace where the
 * shell sandbox lets commands and code write. Added only through the native
 * folder picker (the app refuses home, system folders and folders holding
 * protected settings); each one can be removed.
 */
export function WriteFoldersRow() {
  const [folders, setFolders] = useState<WriteFolder[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .agentWriteFoldersList()
      .then((f) => {
        if (live) setFolders(f);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  const run = async (change: () => Promise<WriteFolder[]>) => {
    setError(null);
    try {
      setFolders(await change());
    } catch (e) {
      setError(String(e));
    }
  };
  return (
    <div className="agent-settings-row" data-testid="write-folders-row">
      <span
        className="agent-settings-label"
        title="Shell commands and code the agent runs write only in the workspace, temporary folders, package caches and the folders listed here."
      >
        Folders commands may write to:
      </span>
      {folders.length === 0 && (
        <span className="agent-settings-value">(none)</span>
      )}
      {folders.map((f) => (
        <span key={f.path} className="agent-settings-value">
          <code>{f.path}</code>
          {f.refused && (
            <span className="agent-settings-hint">
              {" "}
              (not in use: {f.refused})
            </span>
          )}{" "}
          <button
            type="button"
            className="agent-settings-btn"
            aria-label={`Remove ${f.path}`}
            onClick={() => void run(() => api.agentWriteFoldersRemove(f.path))}
          >
            Remove
          </button>
        </span>
      ))}
      <button
        type="button"
        className="agent-settings-btn"
        onClick={() => void run(() => api.agentWriteFoldersAdd())}
      >
        Add folder…
      </button>
      <span className="agent-settings-hint">
        Shell commands and code write only in the workspace (without your home
        folder&apos;s hidden folders and ~/Library when none is set), temporary
        folders, package caches and the folders added here. Home, system
        folders and folders that hold startup or settings files can&apos;t be
        added. Installs into your home or system (brew install, npm install
        -g, pip install --user, git config --global) go through your own
        terminal.
      </span>
      {error && (
        <span className="agent-settings-hint" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
