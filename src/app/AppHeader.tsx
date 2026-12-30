import { Activity, type ComponentProps } from "react";
import { Moon, Sun } from "lucide-react";
import { ModelPicker } from "../components/ModelPicker";
import type { useAppearance } from "../hooks/useAppearance";
import { RamChip } from "./RamChip";
import type { ViewId } from "./view-id";

/** The row above the page: the chat's model picker, or the page's own bar. */
export function AppHeader({
  view,
  picker,
  appearance: { theme, toggleTheme },
}: {
  view: ViewId;
  picker: ComponentProps<typeof ModelPicker>;
  appearance: ReturnType<typeof useAppearance>;
}) {
  return (
    <header>
      {/* Kept like the pages: a model start that fails after the user has
          left the chat still has its error on screen when they return. */}
      <Activity mode={view === "chat" ? "visible" : "hidden"}>
        <ModelPicker {...picker} />
      </Activity>
      {/* Flows and Table draw their title and controls in here through a
          portal, so they share this row with the theme button. */}
      <div
        id="workflow-topbar-slot"
        className="topbar-slot"
        data-testid="workflow-topbar-slot"
        hidden={view !== "workflows"}
      />
      <div
        id="roundtable-topbar-slot"
        className="topbar-slot"
        data-testid="roundtable-topbar-slot"
        hidden={view !== "roundtable"}
      />
      <RamChip />
      <button
        className="theme-toggle topbar-theme"
        onClick={toggleTheme}
        title={
          theme === "dark" ? "Switch to light theme" : "Switch to dark theme"
        }
        aria-label="Toggle theme"
      >
        {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
      </button>
    </header>
  );
}
