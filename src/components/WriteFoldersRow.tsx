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
        title="Folders that commands and code may always write to, besides the workspace, temporary folders and package caches."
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
        Commands you allow one by one can write anywhere but your startup
        files, programs, private data and app settings. Commands that run
        without asking you write only in the workspace, temporary folders,
        package caches and the folders added here. With Full access on, app
        settings are open too. Home, system folders and folders that hold
        startup or settings files can&apos;t be added.
      </span>
      {error && (
        <span className="agent-settings-hint" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
