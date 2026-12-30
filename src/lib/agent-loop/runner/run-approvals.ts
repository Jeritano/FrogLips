/** Reasons valid on a deny-path `ConfirmDecision`. Anything else is normalised
 * to `"user_deny"` for both the model-facing message body and the audit row. */
export const VALID_DENY_REASONS: ReadonlySet<string> = new Set([
  "user_deny",
  "aborted",
  "unattended_denied",
  "needs_person",
]);

/** Per-reason text shown to the model in the rejection body. */
export const DENY_MESSAGE_BY_REASON: Record<string, string> = {
  user_deny: "User denied this tool call.",
  aborted: "Run was aborted before this tool call could complete.",
  unattended_denied:
    "Not run: nobody can approve this call in this run. A Flow card runs calls " +
    "that need approval only when its \"Auto-approve\" box is ticked, and refuses " +
    "some even then, such as irreversible tools.",
  needs_person:
    "Not run: a person must approve each such call (saving a memory, skill or Flow, the " +
    "clipboard, opening a result, a new .env file, a web app on this Mac, or a program " +
    "that uses Ollama), and nobody answered for this run. " +
    "Do not retry it; report what it would have done instead.",
};

/** What the person answered during this run. Only the gates (tool-gates.ts)
 *  write it, and it ends with the run. */
export interface RunApprovals {
  /**
   * The person ticked "Allow all remaining actions for this task": normal-risk
   * calls that can be undone no longer ask. Irreversible tools (delete_path,
   * kill_process, agent_undo) and every other risk, such as a write to a
   * sensitive path, still do.
   */
  trustRun: boolean;
  /** Commands approved for the session while this run was going; the caller's
   *  own list only reaches the next run. */
  readonly remembered: Set<string>;
  /** Calls sent back once because the Trash may do instead (Full access), by
   *  signature; "asked" once the person was asked about one. */
  readonly offeredTrash: Map<string, "offered" | "asked">;
  /** The person said no to the last request they were shown. The model is then
   *  not told to act. */
  refusedByPerson: boolean;
}

export const noApprovalsYet = (): RunApprovals => ({
  trustRun: false,
  remembered: new Set(),
  offeredTrash: new Map(),
  refusedByPerson: false,
});
