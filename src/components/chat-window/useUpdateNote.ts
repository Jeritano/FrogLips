import { useCallback, useState } from "react";
import { MAIN_WINDOW_ONLY } from "../../lib/tauri-api";
import { checkForUpdate } from "../../lib/updater";

/**
 * The note beside "Check now" in the agent settings: how an update check goes,
 * and for a moment which editor opened a file.
 */
export function useUpdateNote() {
  const [updateMsg, setUpdateMsg] = useState<string | null>(null);

  async function checkUpdates() {
    setUpdateMsg("Checking…");
    try {
      const upd = await checkForUpdate();
      if (!upd) {
        setUpdateMsg("Up to date.");
        return;
      }
      setUpdateMsg(`Update available: v${upd.version}. Downloading…`);
      // Installs, then relaunches the app.
      await upd.install();
      setUpdateMsg("Installed. Relaunching…");
    } catch (e) {
      // Updates are installed from the main window only.
      setUpdateMsg(
        String(e).includes("not allowed") ||
          String(e).includes(MAIN_WINDOW_ONLY)
          ? MAIN_WINDOW_ONLY
          : `Update failed: ${e}`,
      );
    }
  }

  const noteOpenedIn = useCallback((label: string) => {
    setUpdateMsg(`Opened in ${label}`);
    setTimeout(
      () => setUpdateMsg((m) => (m && m.startsWith("Opened") ? null : m)),
      2200,
    );
  }, []);

  return { updateMsg, checkUpdates, noteOpenedIn };
}
