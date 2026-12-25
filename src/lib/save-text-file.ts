import { api, MAIN_WINDOW_ONLY } from "./tauri-api";

/**
 * Ask where to save `content` and write it there. Returns the chosen path, or
 * null when the user closed the dialog. The path is checked again natively
 * before the write (roundtable_save_file), which only the main window may call.
 */
export async function saveTextFile(
  filename: string,
  content: string,
  folder?: string | null,
): Promise<string | null> {
  const { save } = await import("@tauri-apps/plugin-dialog");
  const dest = await save({
    defaultPath: folder ? `${folder.replace(/\/+$/, "")}/${filename}` : filename,
    title: "Save file",
  });
  if (!dest) return null;
  await api.roundtableSaveFile(dest, content);
  return dest;
}

/** A failed save, in words for the user. */
export function saveErrorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg === MAIN_WINDOW_ONLY
    ? "This window can't save files. Open the chat in the main window to save it."
    : `Couldn't save the file: ${msg}`;
}
