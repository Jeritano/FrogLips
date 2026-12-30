import { useRef, useState } from "react";
import {
  BarChart3,
  BookOpen,
  Compass,
  GitBranch,
  Image as ImageIcon,
  Menu,
  ShieldCheck,
  Star,
  Stethoscope,
  User,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { logDiag } from "../lib/diagnostics";
import { api } from "../lib/tauri-api";
import type { WindowId } from "./useAppWindows";

/** The hamburger button and its menu. */
export function AppMenu({
  hasChat,
  onOpen,
  onShowKnowledge,
  onShowWizard,
}: {
  /** A chat is open, so there are branches to show. */
  hasChat: boolean;
  onOpen: (id: WindowId) => void;
  onShowKnowledge: () => void;
  onShowWizard: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  // The menu closes shortly after the button loses focus; opening it again
  // within that time cancels the pending close.
  const closeTimer = useRef<number | null>(null);
  const cancelClose = () => {
    if (closeTimer.current != null) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  const item = (
    testId: string,
    Icon: LucideIcon,
    label: string,
    onPick: () => void,
  ) => (
    <button
      type="button"
      role="menuitem"
      data-testid={testId}
      // Keeps the focus on the menu button, whose blur closes the menu.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        setMenuOpen(false);
        onPick();
      }}
    >
      <Icon size={16} aria-hidden="true" /> {label}
    </button>
  );

  async function rerunWizard() {
    try {
      await api.setupCompleteSet(false);
    } catch (err) {
      logDiag({
        level: "warn",
        source: "app",
        message: "setupCompleteSet(false) failed — wizard still opening locally",
        detail: err,
      });
    }
    onShowWizard();
  }

  return (
    <div className="topbar-menu-wrap">
      <button
        type="button"
        className="topbar-btn topbar-hamburger"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label="Menu"
        onClick={() => {
          cancelClose();
          setMenuOpen((v) => !v);
        }}
        onBlur={() => {
          cancelClose();
          closeTimer.current = window.setTimeout(() => {
            setMenuOpen(false);
            closeTimer.current = null;
          }, 150);
        }}
        title="Menu"
      >
        <Menu size={16} />
      </button>
      {menuOpen && (
        <div className="topbar-menu" role="menu">
          {item("open-dashboard", BarChart3, "Dashboard", () =>
            onOpen("dashboard"),
          )}
          {item("menu-memories", Star, "Memories", () => onOpen("memories"))}
          {item("menu-about-you", User, "About You", () => onOpen("aboutYou"))}
          {item("menu-appearance", ImageIcon, "Appearance", () =>
            onOpen("appearance"),
          )}
          {hasChat &&
            item("menu-fork-tree", GitBranch, "Branches", () =>
              onOpen("branches"),
            )}
          {item("menu-settings", Wrench, "Settings…", () => onOpen("settings"))}
          {item("menu-knowledge", BookOpen, "Knowledge", onShowKnowledge)}
          {item("menu-privacy", ShieldCheck, "Privacy & safety", () =>
            onOpen("privacy"),
          )}
          {item("menu-diagnostics", Stethoscope, "Diagnostics", () =>
            onOpen("diagnostics"),
          )}
          {item(
            "menu-rerun-wizard",
            Compass,
            "Re-run setup wizard",
            () => void rerunWizard(),
          )}
        </div>
      )}
    </div>
  );
}
