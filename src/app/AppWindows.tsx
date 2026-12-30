import { lazy, Suspense } from "react";
import type { useAppearance } from "../hooks/useAppearance";
import { useWorkspaceRoot } from "../hooks/useWorkspaceRoot";
import { topOfBranches } from "../lib/branches";
import type { Conversation, ServerStatus } from "../types";
import { MemoriesWindow } from "./MemoriesWindow";
import { ShortcutsOverlay } from "./ShortcutsOverlay";
import type { AppWindowsState } from "./useAppWindows";

// Not needed for first paint: each ships in its own chunk, fetched the first
// time the user opens it.
const Dashboard = lazy(() =>
  import("../components/Dashboard").then((m) => ({ default: m.Dashboard })),
);
const DiagnosticsPanel = lazy(() =>
  import("../components/DiagnosticsPanel").then((m) => ({
    default: m.DiagnosticsPanel,
  })),
);
const PrivacyPanel = lazy(() =>
  import("../components/PrivacyPanel").then((m) => ({
    default: m.PrivacyPanel,
  })),
);
const ForkTreeModal = lazy(() =>
  import("../components/ForkTree").then((m) => ({ default: m.ForkTreeModal })),
);
const AboutYouModal = lazy(() =>
  import("../components/AboutYouModal").then((m) => ({
    default: m.AboutYouModal,
  })),
);
const AppearanceModal = lazy(() =>
  import("../components/AppearanceModal").then((m) => ({
    default: m.AppearanceModal,
  })),
);
const SettingsModal = lazy(() =>
  import("../components/SettingsModal").then((m) => ({
    default: m.SettingsModal,
  })),
);

interface Props {
  windows: AppWindowsState;
  status: ServerStatus | null;
  /** The chat that is open. */
  current: Conversation | null;
  conversations: Conversation[];
  /** Changes when memories were added elsewhere. */
  memoryTick: number;
  appearance: ReturnType<typeof useAppearance>;
  onPickBranch: (c: Conversation) => void;
  onShowWizard: () => void;
}

/**
 * The windows opened from the menu, the palette and the keyboard. Each is
 * mounted only while open, so its chunk is not fetched at start-up. They share
 * one stacking level: of two that are open, the later one here is on top.
 *
 * No Suspense fallback: a spinner would only flash over the chat for the few
 * milliseconds a chunk takes.
 */
export function AppWindows({
  windows: { isOpen, close },
  status,
  current,
  conversations,
  memoryTick,
  appearance: { theme, themePref, setThemePref },
  onPickBranch,
  onShowWizard,
}: Props) {
  // Read before Memories opens, so its first list is already the folder's.
  const workspaceRoot = useWorkspaceRoot() ?? null;
  return (
    <>
      {isOpen.dashboard && (
        <Suspense fallback={null}>
          <Dashboard open onClose={() => close("dashboard")} />
        </Suspense>
      )}
      {isOpen.memories && (
        <MemoriesWindow
          refreshToken={memoryTick}
          workspaceRoot={workspaceRoot}
          conversationId={current?.id ?? null}
          onClose={() => close("memories")}
        />
      )}
      {isOpen.aboutYou && (
        <Suspense fallback={null}>
          <AboutYouModal onClose={() => close("aboutYou")} />
        </Suspense>
      )}
      {isOpen.appearance && (
        <Suspense fallback={null}>
          <AppearanceModal
            open
            onClose={() => close("appearance")}
            theme={theme}
            themePref={themePref}
            onSetThemePref={setThemePref}
          />
        </Suspense>
      )}
      {isOpen.diagnostics && (
        <Suspense fallback={null}>
          <DiagnosticsPanel open onClose={() => close("diagnostics")} />
        </Suspense>
      )}
      {isOpen.privacy && (
        <Suspense fallback={null}>
          <PrivacyPanel open onClose={() => close("privacy")} status={status} />
        </Suspense>
      )}
      {isOpen.shortcuts && (
        <ShortcutsOverlay onClose={() => close("shortcuts")} />
      )}
      {isOpen.settings && (
        <Suspense fallback={null}>
          <SettingsModal
            open
            onClose={() => close("settings")}
            status={status}
            themePref={themePref}
            onSetThemePref={setThemePref}
            onRerunWizard={onShowWizard}
          />
        </Suspense>
      )}
      {isOpen.branches && (
        <Suspense fallback={null}>
          <ForkTreeModal
            open
            onClose={() => close("branches")}
            rootId={current ? topOfBranches(current.id, conversations) : null}
            onSelect={(id) => {
              const c = conversations.find((x) => x.id === id);
              if (c) onPickBranch(c);
              close("branches");
            }}
          />
        </Suspense>
      )}
    </>
  );
}
