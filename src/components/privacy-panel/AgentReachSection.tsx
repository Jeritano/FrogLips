import type { AgentReach } from "./useAgentReach";

/** Where the agent's tools work, and which of them ask first. */
export function AgentReachSection({ reach }: { reach: AgentReach }) {
  const { workspace, workspaceUnavailable, sandbox, writeFolders } = reach;
  return (
    <section className="privacy-section">
      <h3>What the agent can touch</h3>
      {workspaceUnavailable ? (
        <p className="privacy-scope" data-testid="privacy-workspace">
          Workspace: <code>{workspaceUnavailable}</code> — unavailable, so
          file and shell tools are off until it is back or you choose
          another folder.
        </p>
      ) : (
        <p className="privacy-scope" data-testid="privacy-workspace">
          Workspace:{" "}
          <code>
            {workspace ??
              "home folder, minus protected locations (no workspace set)"}
          </code>
          {workspace
            ? " — the agent's file tools read and write only in this folder; shell commands start here and are limited by the shell sandbox."
            : " — set a workspace to confine the agent's file tools to one folder."}
        </p>
      )}
      {sandbox && (
        <p
          className={sandbox.active ? "privacy-muted" : "privacy-scope"}
          data-testid="privacy-sandbox"
        >
          {sandbox.active
            ? `Shell sandbox: on. Commands and code that run without asking you write only in the workspace, temporary folders, package caches${writeFolders.length > 0 ? ` and ${writeFolders.map((f) => f.path).join(", ")}` : ""} (Agent settings › Folders commands may write to). Ones you allow can write elsewhere too, apart from app settings in your home folder, which only Full access opens. None can change startup files or programs, read your keys and passwords, use the clipboard, mount or eject disks or use Froglips' macOS permissions, and what they start stops when the command ends. It reduces the risk but does not remove it, so approve only commands you trust.`
            : `Shell sandbox: off${sandbox.reason ? ` (${sandbox.reason})` : ""}. Shell, code and AppleScript tools are refused until it is available again.`}
        </p>
      )}
      <p className="privacy-muted" data-testid="privacy-confirm-claim">
        File writes, deletes and shell commands ask before they run, unless
        you approved them in advance. Web
        search and page fetches send the search terms or page address to
        the web. Once a run has read files, results or other content, a
        search or a request to a site you did not name asks first and
        shows the full address; remote runs refuse it, and Flow cards
        contact only the sites listed in each card&apos;s editor (taken
        from its instructions; check that list) unless you allowed any
        site for them. Removing the web and browser tools stops the
        agent&apos;s own web requests. Other tools can still reach the
        network, among them shell commands, code, AppleScript, background
        tasks, apps the agent opens, Computer Use and MCP tools. For a run
        that should stay offline, allow only the tools it needs, leave
        those out, and use a model that runs on this Mac.
      </p>
    </section>
  );
}
