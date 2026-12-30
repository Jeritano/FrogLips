import type { Dispatch, SetStateAction } from "react";
import { X } from "lucide-react";
import { shownText } from "../../lib/copy-text";
import { saveErrorText, saveTextFile } from "../../lib/save-text-file";
import type { UnsavedCode } from "../../lib/unsaved-code";

/** Says that the model left a requested file in the chat, and offers to save
 *  it when there is one block of code to save. */
export function UnsavedCodeBar({
  unsaved,
  workspaceRoot,
  onChange,
  setErr,
}: {
  unsaved: UnsavedCode;
  workspaceRoot: string | null;
  onChange: Dispatch<SetStateAction<UnsavedCode | null>>;
  setErr: (message: string) => void;
}) {
  async function save() {
    if (unsaved.code == null) return;
    try {
      const dest = await saveTextFile(
        unsaved.filename,
        shownText(unsaved.code),
        workspaceRoot,
      );
      if (!dest) return;
      // Another chat may be open by now, with or without a bar of its own.
      onChange((shown) =>
        shown === unsaved
          ? { ...unsaved, code: null, message: `Saved to ${dest}` }
          : shown,
      );
    } catch (e) {
      setErr(saveErrorText(e));
    }
  }

  return (
    <div
      className="unsaved-code-bar"
      role="status"
      data-testid="unsaved-code-bar"
    >
      <span className="unsaved-code-text">{unsaved.message}</span>
      {unsaved.code != null && (
        <button
          type="button"
          className="route-toggle"
          data-testid="unsaved-code-save"
          onClick={() => void save()}
        >
          Save as file…
        </button>
      )}
      <button
        type="button"
        className="unsaved-code-close"
        onClick={() => onChange(null)}
        aria-label="Dismiss"
        title="Dismiss"
      >
        <X size={16} />
      </button>
    </div>
  );
}
