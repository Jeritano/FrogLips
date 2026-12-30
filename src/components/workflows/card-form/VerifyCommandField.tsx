import { useState } from "react";
import {
  hasLineBreak,
  oneLineVerifyCommand,
  verifyCommandProblem,
  visibleCommandText,
} from "../../../lib/workflow/command-text";

/** A one-line replacement for `command`, shown in full before it is used. */
function OneLineOffer({
  command,
  onUse,
  onDismiss,
}: {
  command: string | null;
  onUse: (cmd: string) => void;
  onDismiss?: () => void;
}) {
  return (
    <p className="wf-field-hint" data-testid="wf-verify-cmd-offer">
      {command ? (
        <>
          As one line: <code>{command}</code>{" "}
          <button
            type="button"
            className="wf-btn"
            data-testid="wf-verify-cmd-use"
            onClick={() => onUse(command)}
          >
            Use this
          </button>
        </>
      ) : (
        "These lines cannot be joined safely. Enter one command, or put the steps in a script and run that."
      )}
      {onDismiss && (
        <>
          {" "}
          <button type="button" className="wf-btn" onClick={onDismiss}>
            Cancel
          </button>
        </>
      )}
    </p>
  );
}

/** Why the verify command cannot be saved, with every hidden character shown. */
function VerifyCommandError({
  command,
  onFix,
}: {
  command?: string | null;
  onFix: (cmd: string) => void;
}) {
  const trimmed = command?.trim();
  const problem = verifyCommandProblem(trimmed);
  if (!trimmed || !problem) return null;
  return (
    <>
      <p className="wf-field-error" data-testid="wf-verify-cmd-error">
        {problem} As written: <code>{visibleCommandText(trimmed)}</code>
      </p>
      <OneLineOffer command={oneLineVerifyCommand(trimmed)} onUse={onFix} />
    </>
  );
}

/**
 * A single-line verify command field: pasted lines are joined only once the
 * user accepts the result, and a saved multi-line command stays read-only.
 */
export function VerifyCommandField({
  value,
  onChange,
}: {
  value: string | null | undefined;
  onChange: (cmd: string | null) => void;
}) {
  const current = value ?? "";
  const [pasted, setPasted] = useState<{ result: string | null } | null>(null);
  const locked = hasLineBreak(current.trim());
  return (
    <>
      <label>
        <span>Verify command (optional)</span>
        <input
          type="text"
          data-testid="wf-verify-cmd"
          placeholder="e.g. npm test --silent"
          value={current}
          readOnly={locked}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.preventDefault();
          }}
          onPaste={(e) => {
            const text = e.clipboardData.getData("text");
            if (!hasLineBreak(text.trim())) return;
            e.preventDefault();
            const el = e.currentTarget;
            const start = el.selectionStart ?? current.length;
            const end = el.selectionEnd ?? start;
            const line = oneLineVerifyCommand(text);
            setPasted({
              result:
                line == null
                  ? null
                  : `${current.slice(0, start)}${line}${current.slice(end)}`,
            });
          }}
          onChange={(e) => {
            setPasted(null);
            onChange(e.target.value || null);
          }}
        />
      </label>
      {pasted && (
        <>
          <p className="wf-field-hint">
            The pasted text has more than one line. A verify command is one line.
          </p>
          <OneLineOffer
            command={pasted.result}
            onUse={(cmd) => {
              setPasted(null);
              onChange(cmd);
            }}
            onDismiss={() => setPasted(null)}
          />
        </>
      )}
      <VerifyCommandError command={value} onFix={(cmd) => onChange(cmd)} />
      {locked && (
        <button
          type="button"
          className="wf-btn"
          data-testid="wf-verify-cmd-clear"
          onClick={() => onChange(null)}
        >
          Clear the command
        </button>
      )}
    </>
  );
}
