import { useEffect, useState } from "react";
import { isThemePref, type useAppearance } from "../hooks/useAppearance";
import { applyAllAppearance } from "../lib/appearance";
import { applyBubbleColor } from "../lib/bubble-color";
import { logDiag } from "../lib/diagnostics";
import { configureMemory } from "../lib/memory-client";
import { releaseEarlierPageRuns } from "../lib/run-lease";
import { api } from "../lib/tauri-api";
import type { ServerStatus } from "../types";

/**
 * The tour opens by itself for a new user, which it takes from this flag being
 * absent. A returning user may never have had the flag, so it is set for them.
 */
function seedTourSeen() {
  try {
    if (localStorage.getItem("froglips.tourSeen") === null) {
      localStorage.setItem("froglips.tourSeen", "true");
    }
  } catch {
    /* private mode / quota — tour reads the same key defensively */
  }
}

/**
 * What the window does once when it opens: load the status, the chats and the
 * settings, and decide whether the setup wizard shows.
 *
 * `wizardOpen` is undefined until that is known, so neither the wizard nor the
 * tour flashes up for a returning user.
 */
export function useStartup({
  setStatus,
  refreshConversations,
  applyPersistedTheme,
}: {
  setStatus: (s: ServerStatus) => void;
  refreshConversations: () => Promise<void>;
  applyPersistedTheme: ReturnType<typeof useAppearance>["applyPersistedTheme"];
}): {
  wizardOpen: boolean | undefined;
  setWizardOpen: (open: boolean) => void;
} {
  const [wizardOpen, setWizardOpen] = useState<boolean | undefined>(undefined);

  async function refreshStatus() {
    try {
      setStatus(await api.serverStatus());
    } catch (err) {
      logDiag({
        level: "warn",
        source: "app",
        message: "refreshStatus: serverStatus() failed",
        detail: err,
      });
    }
  }

  useEffect(() => {
    // StrictMode runs effects twice in development; answers to the first run
    // are dropped, so the two cannot overwrite each other.
    let ignored = false;
    refreshStatus();
    refreshConversations();
    // Shown as well when the question fails: better the wizard once too often
    // than a new user in front of an empty app.
    Promise.all([api.setupCompleteGet(), api.settingsGet()])
      .then(async ([done, s]) => {
        if (ignored) return;
        if (done) {
          seedTourSeen();
          setWizardOpen(false);
          return;
        }
        if (s.last_model) {
          // An install from before the wizard existed: mark it as set up.
          seedTourSeen();
          await api.setupCompleteSet(true).catch(() => {});
          if (ignored) return;
          setWizardOpen(false);
          return;
        }
        // A new user: the tour flag stays unset, so the tour follows.
        setWizardOpen(true);
      })
      .catch((err) => {
        if (ignored) return;
        logDiag({
          level: "info",
          source: "app",
          message:
            "setupCompleteGet/settingsGet rejected — defaulting to showing the wizard",
          detail: err,
        });
        setWizardOpen(true);
      });
    api
      .settingsGet()
      .then((s) => {
        if (ignored) return;
        configureMemory({
          embeddingModel: s.embedding_model,
          recallThreshold: s.recall_threshold,
        });
        if (isThemePref(s.theme)) {
          applyPersistedTheme(s.theme);
        }
        // After the theme: the code palettes are chosen per theme.
        applyAllAppearance();
        applyBubbleColor();
      })
      .catch((err) => {
        if (ignored) return;
        logDiag({
          level: "warn",
          source: "app",
          message:
            "settingsGet() rejected on startup — memory client may use defaults",
          detail: err,
        });
      });
    return () => {
      ignored = true;
    };
  }, []);

  // A reload or crash of this page leaves its runs registered, which would keep
  // the workspace locked until restart. Only earlier loads of this window lose
  // theirs; runs this page started survive a remount.
  useEffect(releaseEarlierPageRuns, []);

  return { wizardOpen, setWizardOpen };
}
