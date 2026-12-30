/** Whether the card's tools run without asking, and what that covers. */
export function AutoApproveField({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <>
      <label className="wf-field wf-field-check">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>Auto-approve this agent's tool calls.</span>
      </label>
      <p className="wf-field-hint" style={{ marginTop: "-4px" }}>
        When checked, this agent runs its tool calls without asking, in
        manual and scheduled runs, inside the folder you approve it for.
        Irreversible tools such as <code>delete_path</code> stay refused,
        and so do calls the risk check marks destructive or piped from
        the network (MCP tools aside). That check knows only some
        patterns, so other commands and code the card&apos;s tools
        allow, file deletes included, run without asking. The tools
        that keep something after the run, saving a memory
        (<code>remember</code>), setting the clipboard
        (<code>clipboard_set</code>), showing you a result
        (<code>open_result</code>), saving or deleting a skill and
        saving a Flow (<code>create_flow</code>), ask you about every
        call in a run you start, checked or not, and are refused in
        scheduled runs. Unchecked: a run you start asks you once,
        before it begins, to allow the other tools that need approval
        for that run; scheduled runs refuse them.
      </p>
    </>
  );
}
