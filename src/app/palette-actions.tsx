import { Compass } from "lucide-react";
import { paletteIcons, type PaletteAction } from "../components/CommandPalette";
import { startFirstRunTour } from "../components/FirstRunTour";
import type { WindowId } from "./useAppWindows";
import type { ViewId } from "./view-id";

/** The commands of the palette (Cmd+K). Chats are added by the palette. */
export function paletteActions({
  setView,
  openWindow,
  newChat,
  toggleTheme,
  focusModelPicker,
  openModelLibrary,
  showWizard,
}: {
  setView: (v: ViewId) => void;
  openWindow: (id: WindowId) => void;
  newChat: () => void;
  toggleTheme: () => void;
  focusModelPicker: () => void;
  openModelLibrary: () => void;
  showWizard: () => void;
}): PaletteAction[] {
  return [
    {
      id: "view-flows",
      label: "Go to Flows",
      hint: "view",
      icon: paletteIcons.flows,
      run: () => setView("workflows"),
    },
    {
      id: "view-chat",
      label: "Go to Chat",
      hint: "view",
      icon: paletteIcons.chat,
      run: () => setView("chat"),
    },
    {
      id: "view-table",
      label: "Go to Table (Roundtable)",
      hint: "view",
      icon: paletteIcons.table,
      run: () => setView("roundtable"),
    },
    {
      id: "view-knowledge",
      label: "Go to Knowledge",
      hint: "view",
      icon: paletteIcons.knowledge,
      run: () => setView("knowledge"),
    },
    {
      id: "view-tools",
      label: "Go to Skills & Tools",
      hint: "view",
      icon: paletteIcons.tools,
      run: () => setView("mcp"),
    },
    {
      id: "new-chat",
      label: "New chat",
      hint: "⌘N",
      icon: paletteIcons.newChat,
      run: newChat,
    },
    {
      id: "toggle-theme",
      label: "Toggle light/dark theme",
      icon: paletteIcons.theme,
      run: toggleTheme,
    },
    {
      id: "open-memories",
      label: "Open Memories",
      hint: "modal",
      run: () => openWindow("memories"),
    },
    {
      id: "open-dashboard",
      label: "Open Dashboard",
      hint: "modal",
      run: () => openWindow("dashboard"),
    },
    {
      id: "open-diagnostics",
      label: "Open Diagnostics",
      hint: "modal",
      run: () => openWindow("diagnostics"),
    },
    {
      id: "open-privacy",
      label: "Open Privacy & Security",
      hint: "modal",
      run: () => openWindow("privacy"),
    },
    {
      id: "focus-model",
      label: "Focus model picker",
      run: focusModelPicker,
    },
    {
      id: "open-library",
      label: "Browse & download models",
      hint: "⌘L",
      run: openModelLibrary,
    },
    {
      id: "open-settings",
      label: "Open Settings",
      hint: "⌘,",
      run: () => openWindow("settings"),
    },
    {
      id: "keyboard-shortcuts",
      label: "Keyboard shortcuts",
      hint: "?",
      run: () => openWindow("shortcuts"),
    },
    {
      id: "take-a-tour",
      label: "Take a tour",
      hint: "intro",
      icon: <Compass size={14} />,
      run: () => startFirstRunTour(),
    },
    {
      id: "rerun-wizard",
      label: "Re-run setup wizard",
      run: showWizard,
    },
  ];
}
