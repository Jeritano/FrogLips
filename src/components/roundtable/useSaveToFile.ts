import { useCallback, useState } from "react";
import { api } from "../../lib/tauri-api";
import type { RoundtableTotals, Turn } from "../../lib/roundtable/types";
import { outcomeToMarkdown } from "./outcomes";

/**
 * Saves a transcript to a file the user picks, as Markdown or JSON. `fileMsg`
 * says where it went or what went wrong.
 */
export function useSaveToFile() {
  const [fileMsg, setFileMsg] = useState<string | null>(null);

  const saveToFile = useCallback(
    async (topic: string, turns: Turn[], totals: RoundtableTotals) => {
      setFileMsg(null);
      const failed = (e: unknown) =>
        setFileMsg(
          `Save failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      let dest: string | null = null;
      try {
        const { save } = await import("@tauri-apps/plugin-dialog");
        const base =
          (topic || "roundtable")
            .replace(/[^a-z0-9._-]+/gi, "_")
            .slice(0, 50) || "roundtable";
        dest = await save({
          defaultPath: `${base}.md`,
          filters: [
            { name: "Markdown", extensions: ["md"] },
            { name: "JSON", extensions: ["json"] },
          ],
          title: "Save roundtable outcome",
        });
      } catch (e) {
        failed(e);
        return;
      }
      if (!dest) return;
      const content = dest.toLowerCase().endsWith(".json")
        ? JSON.stringify({ topic, totals, turns }, null, 2)
        : outcomeToMarkdown(topic, turns, totals);
      try {
        await api.roundtableSaveFile(dest, content);
        setFileMsg(`Saved to ${dest}`);
      } catch (e) {
        failed(e);
      }
    },
    [],
  );

  return { fileMsg, setFileMsg, saveToFile };
}
