/** How to install llmpm, and why a copy that is there is not used. */
export function LlmpmNotFound({ reason }: { reason: string | null }) {
  return (
    <div
      className="llmpm-panel"
      data-testid="llmpm-panel"
      style={{ padding: "var(--space-4)" }}
    >
      <p style={{ color: "var(--text-2)" }}>
        <strong>llmpm not found.</strong> Install it, then reopen:
      </p>
      <pre className="ui-input" style={{ padding: "var(--space-3)" }}>
        python3 -m venv ~/.llmpm/venv && ~/.llmpm/venv/bin/pip install llmpm
      </pre>
      {reason && (
        <p style={{ color: "var(--text-3)", fontSize: "var(--fs-xs)" }}>
          {reason}
        </p>
      )}
      <p style={{ color: "var(--text-3)", fontSize: "var(--fs-xs)" }}>
        pipx, uv tool and Homebrew installs work too. Froglips runs llmpm
        only from a place the agent sandbox write-protects or your account
        cannot write, and checks the code it loads the same way; to use
        another copy, set the <code>LLMPM_BIN</code> env var to its path, and
        the sandbox write-protects that copy too. A copy that loads code from
        a project folder (an editable install) is not run.
      </p>
    </div>
  );
}
