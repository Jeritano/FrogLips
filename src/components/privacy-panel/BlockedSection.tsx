/** What the agent's file and web tools never reach, and the exceptions. */
export function BlockedSection() {
  return (
    <section className="privacy-section">
      <h3>Blocked for the agent's file and web tools</h3>
      <ul className="privacy-list">
        <li>
          SSH and GPG keys, AWS credential files, the macOS Keychain files
          and browser profiles
        </li>
        <li>
          <code>.env</code> and <code>credentials</code> files (shell
          commands can still read them), and Froglips' own secret store
        </li>
        <li>
          Writes to system folders (<code>/etc</code>,{" "}
          <code>/System</code>), launch agents and shell startup files
        </li>
        <li>
          Internal, loopback and cloud-metadata addresses for the web tools
          (SSRF-pinned)
        </li>
      </ul>
      <p className="privacy-muted">
        Three exceptions, each asked about every time: creating a new{" "}
        <code>.env</code> file (existing ones are never opened or changed),
        opening a web app that runs on this Mac in the agent&apos;s browser,
        and letting a program the agent runs use your Ollama models.
      </p>
      <p className="privacy-muted">
        Path checks are case-insensitive. Untrusted text from the web,
        files and tools is fenced as data, which makes it harder for that
        text to steer the agent; your approvals are what stop an action.
      </p>
    </section>
  );
}
