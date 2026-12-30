import { useEffect, useMemo, useRef, useState } from "react";
import { useModelLocality } from "../hooks/useModelLocality";
import { ShieldCheck, Lock, Cloud, X } from "lucide-react";
import { useModalA11y } from "../lib/use-modal-a11y";
import { api, type ProxyStatus } from "../lib/tauri-api";
import { AuditLog } from "./AuditLog";
import type { SandboxStatus, ServerStatus, WriteFolder } from "../types";
import {
  cloudProviderLabel,
  isCloudModel,
  modelLocation,
  modelServiceName,
} from "../lib/model-locality";
import { loadRoutes } from "../lib/chat-router";
import {
  getCloudShare,
  setCloudShare,
  type CloudShareKind,
} from "../lib/cloud-sharing";
import { isBackdropClick } from "../lib/backdrop";

/* ── Privacy & safety panel ─────────────────────────────────────────────────
 *
 * States where the active chat model runs and exactly what a send carries,
 * what the agent can touch, what is always blocked, and the local-only agent
 * activity log. The verdict comes from the live App status and the shared
 * locality test, never from a backend name alone.
 *
 * Copy mirrors the real gates documented in SECURITY.md. The confirmation
 * claims below are pinned against the tool registry by a unit test.
 */

/** Tools the panel says always ask before running. */
export const PANEL_ASKS_FIRST_TOOLS = [
  "write_file",
  "edit_file",
  "delete_path",
  "run_shell",
] as const;
/** Tools the panel says have no per-call prompt of their own: they ask only
 *  under the egress rule (a site not named, once the run holds content). */
export const PANEL_NO_PROMPT_TOOLS = ["web_search", "web_fetch"] as const;

const SHARE_ROWS: Array<{ kind: CloudShareKind; label: string }> = [
  { kind: "profile", label: "About You profile" },
  { kind: "memories", label: "Recalled memories" },
  { kind: "documents", label: "Indexed document excerpts" },
];

export function PrivacyPanel({
  open,
  onClose,
  status,
}: {
  open: boolean;
  onClose: () => void;
  /** Live chat status from App (the same object the chat sends with). */
  status: ServerStatus | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open, onClose, containerRef: ref });
  // Where the active model runs decides which warnings apply.
  useModelLocality(status);

  const [share, setShare] = useState<Record<CloudShareKind, boolean>>(() => ({
    profile: getCloudShare("profile"),
    memories: getCloudShare("memories"),
    documents: getCloudShare("documents"),
  }));
  const [workspace, setWorkspace] = useState<string | null>(null);
  // The chosen folder when it cannot be reached (file tools are off then).
  const [workspaceUnavailable, setWorkspaceUnavailable] = useState<
    string | null
  >(null);
  // Shell sandbox state; null = not known (not asked yet, or the check failed).
  const [sandbox, setSandbox] = useState<SandboxStatus | null>(null);
  const [writeFolders, setWriteFolders] = useState<WriteFolder[]>([]);

  // Outbound proxy (Tor/SOCKS). `proxy` is the editable input; `proxyStatus`
  // is the live state of whatever is currently saved.
  const [proxy, setProxy] = useState("");
  const [proxyStatus, setProxyStatus] = useState<ProxyStatus | null>(null);
  // The saved proxy URL the user confirmed cannot reach their local network.
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [proxyBusy, setProxyBusy] = useState(false);
  const [proxyMsg, setProxyMsg] = useState<string | null>(null);

  // Silent refresh for on-open / after-save (no message spam).
  const refreshProxyStatus = async () => {
    try {
      setProxyStatus(await api.webProxyStatus());
    } catch {
      setProxyStatus(null);
    }
  };

  async function setConfirmation(on: boolean) {
    const url = proxyStatus?.url ?? null;
    setProxyBusy(true);
    try {
      await api.settingsSet({ web_proxy_confirmed: on ? url : null });
      setConfirmed(on ? url : null);
      await refreshProxyStatus();
    } catch (e) {
      setProxyMsg(`Couldn't save: ${e}`);
    } finally {
      setProxyBusy(false);
    }
  }

  // Test button: ALWAYS reports a result so the click is never silent —
  // reachable / not reachable / no proxy saved / error.
  async function testProxy() {
    setProxyBusy(true);
    setProxyMsg("Checking…");
    try {
      const st = await api.webProxyStatus();
      setProxyStatus(st);
      if (!st.enabled) {
        setProxyMsg(
          proxy.trim()
            ? "No proxy saved yet — click Save first, then Test."
            : "No proxy configured — requests go out directly.",
        );
      } else if (st.reachable === true) {
        setProxyMsg(
          `● Reachable — ${st.url} is answering. Requests go through it, except those listed as not covered.`,
        );
      } else {
        setProxyMsg(
          `● NOT reachable — ${st.url ?? "the proxy"} isn't answering on its port. Requests fail (there is no direct fallback). Start Tor (SOCKS 9050) or fix the URL.`,
        );
      }
    } catch (e) {
      setProxyMsg(`Couldn't check proxy status: ${e}`);
    } finally {
      setProxyBusy(false);
    }
  }

  async function saveProxy() {
    setProxyBusy(true);
    setProxyMsg(null);
    try {
      await api.settingsSet({ web_proxy: proxy.trim() || null });
      // Saving here is the user's choice that ends a pause from unreadable settings.
      let resumeNote = "";
      if (proxyStatus?.held) {
        try {
          await api.webProxyResume();
        } catch (e) {
          resumeNote = ` Note: ${e}.`;
        }
      }
      await refreshProxyStatus();
      setProxyMsg(
        (proxy.trim()
          ? "Saved. New requests go through the proxy. The Ollama service Froglips started restarts with it; other programs already running keep the setting they started with until they restart."
          : "Proxy disabled — requests go out directly.") + resumeNote,
      );
    } catch (e) {
      setProxyMsg(`Couldn't save: ${e}`);
    } finally {
      setProxyBusy(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    void (async () => {
      try {
        const ws = await api.agentWorkspaceStatus();
        setWorkspace(ws.workspace_root);
        setWorkspaceUnavailable(ws.unavailable);
      } catch {
        setWorkspaceUnavailable(null);
        try {
          setWorkspace(await api.agentGetWorkspace());
        } catch {
          setWorkspace(null);
        }
      }
      try {
        setSandbox(await api.agentSandboxStatus());
      } catch {
        setSandbox(null);
      }
      try {
        setWriteFolders(
          (await api.agentWriteFoldersList()).filter((f) => !f.refused),
        );
      } catch {
        setWriteFolders([]);
      }
      try {
        const s = await api.settingsGet();
        setProxy(s.web_proxy ?? "");
        setConfirmed(s.web_proxy_confirmed ?? null);
      } catch {
        setProxy("");
      }
      void refreshProxyStatus();
    })();
  }, [open]);

  const active = status?.running && status.model ? status : null;
  const location = active
    ? modelLocation(active.backend, active.model)
    : ("none" as const);
  const cloudRoutes = useMemo(() => {
    if (!open) return [];
    let on = false;
    try {
      on = localStorage.getItem("chat.autoRoute") === "1";
    } catch {
      on = false;
    }
    if (!on) return [];
    return loadRoutes().filter((r) => isCloudModel(r.backend, r.model));
  }, [open]);
  const isLocal = location === "local" && cloudRoutes.length === 0;
  const provider = active
    ? cloudProviderLabel(active.backend, active.model)
    : "";
  const sharedNames = SHARE_ROWS.filter((r) => share[r.kind]).map((r) =>
    r.label.toLowerCase(),
  );

  function toggleShare(kind: CloudShareKind, on: boolean) {
    setCloudShare(kind, on);
    setShare((prev) => ({ ...prev, [kind]: on }));
  }

  return (
    <div
      className="dashboard-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Privacy and safety"
      data-testid="privacy-panel"
      ref={ref}
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
    >
      <div className="dashboard-modal privacy-modal">
        <div className="privacy-header">
          <div>
            <h2 className="privacy-title">
              <ShieldCheck size={18} aria-hidden="true" /> Privacy &amp; safety
            </h2>
            <p className="privacy-subtitle">
              Local-first posture, agent sandbox, and egress controls.
            </p>
          </div>
          <button
            className="dashboard-close"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <div className="privacy-body">
          <div
            className={`privacy-trust ${isLocal || location === "none" ? "is-local" : "is-cloud"}`}
            data-testid="privacy-verdict"
          >
          {location === "none" ? (
            <>
              <Lock size={16} aria-hidden="true" />
              <span>
                <strong>No model running.</strong> No chat messages are being
                sent to a model.
                Local models (Ollama, MLX, native) keep chats on this Mac;
                cloud models send each message to their provider.
              </span>
            </>
          ) : location === "local" ? (
            <>
              <Lock size={16} aria-hidden="true" />
              <span>
                <strong>Local model active ({active?.model}).</strong> Prompts,
                files, memory and chat history are processed on this Mac. No
                accounts, no telemetry. Web tools reach the internet only when
                the agent uses them.
              </span>
            </>
          ) : (
            <>
              <Cloud size={16} aria-hidden="true" />
              <span>
                <strong>
                  {location === "network"
                    ? `Model on another machine active (${active?.model} via ${provider}).`
                    : location === "unknown"
                      ? `Model not confirmed to run on this Mac (${active?.model} via ${modelServiceName(active?.backend, active?.model)}).`
                      : `Cloud model active (${active?.model} via ${provider}).`}
                </strong>{" "}
                Each message you send goes to {provider} together with this
                chat&apos;s earlier messages, attached images and any tool
                results in it.{" "}
                {sharedNames.length > 0
                  ? `Also sent: ${sharedNames.join(", ")}.`
                  : "Your About You profile, memories and document excerpts are not sent."}
              </span>
            </>
          )}
        </div>
        {cloudRoutes.length > 0 && (
          <p className="privacy-muted" data-testid="privacy-cloud-routes">
            Auto-route can send messages to cloud models:{" "}
            {cloudRoutes.map((r) => `${r.label} (${r.model})`).join(", ")}.
            Before a conversation that has stayed on this Mac moves to one of
            them, you are asked first.
          </p>
        )}

        <section className="privacy-section">
          <h3>Sharing with cloud models</h3>
          <p className="privacy-muted">
            Private context is added to messages sent to a cloud model, or to
            a model on another machine in your network, only if you switch it
            on here. Models known to run on this Mac always get it; an Ollama
            model Froglips cannot place counts as a cloud model. In agent mode
            the memory and knowledge-search tools follow the same switches.
          </p>
          {SHARE_ROWS.map((r) => (
            <label key={r.kind} className="privacy-share-row">
              <input
                type="checkbox"
                checked={share[r.kind]}
                onChange={(e) => toggleShare(r.kind, e.target.checked)}
              />{" "}
              Send my {r.label.toLowerCase()} to cloud models
            </label>
          ))}
        </section>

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
                ? `Shell sandbox: on. Commands and code that run without asking you write only in ${workspace ? "the workspace, " : ""}temporary folders, package caches${writeFolders.length > 0 ? ` and ${writeFolders.map((f) => f.path).join(", ")}` : ""} (Agent settings › Folders commands may write to). Ones you allow can write elsewhere too, apart from app settings in your home folder, which only Full access opens. None can change startup files or programs, read your keys and passwords, use the clipboard, mount or eject disks or use Froglips' macOS permissions, and what they start stops when the command ends. It reduces the risk but does not remove it, so approve only commands you trust.`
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

        <section className="privacy-section">
          <h3>Outbound proxy</h3>
          <p className="privacy-muted">
            Send the app's requests to the internet through a proxy — typically
            Tor: web tools and the browser tool, cloud model APIs and custom
            backends, the Hugging Face, ModelScope and Ollama catalogs, the chat
            connectors, the updater, and shell commands and code the agent runs
            (the shell sandbox refuses their direct connections). Use{" "}
            <code>socks5h://127.0.0.1:9050</code>: the <code>h</code> has the
            proxy look up site names, so this Mac does not look up the names of
            requests that go through it. With plain{" "}
            <code>socks5://</code> names are looked up here. Requests to
            localhost, 127.0.0.1, ::1 and 0.0.0.0 are never proxied, so local
            Ollama/MLX keep working. Froglips' own requests
            use only the proxy set here: one set in macOS network settings or
            in the environment is ignored, and blank means direct.
          </p>
          <div className="privacy-proxy-row">
            <input
              type="text"
              className="privacy-proxy-input"
              placeholder="socks5h://127.0.0.1:9050  (blank = direct)"
              value={proxy}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => setProxy(e.target.value)}
              aria-label="Egress proxy URL"
            />
            <button
              type="button"
              className="privacy-proxy-save is-primary"
              onClick={() => void saveProxy()}
              disabled={proxyBusy}
            >
              {proxyBusy ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              className="privacy-proxy-save"
              onClick={() => void testProxy()}
              disabled={proxyBusy}
            >
              Test
            </button>
          </div>
          {proxyStatus?.held && (
            <p className="privacy-muted" role="alert" data-testid="proxy-held">
              ● Paused: {proxyStatus.held}. Enter your proxy, or leave the field
              blank to connect directly, then press Save.
            </p>
          )}
          {proxyStatus && !proxyStatus.enabled && proxyStatus.system_proxy && (
            <p className="privacy-muted" data-testid="proxy-system">
              macOS network settings use {proxyStatus.system_proxy.label}.
              Froglips' own requests do not: with this field blank they go out
              directly, and fail on a network that only lets traffic out
              through that proxy.{" "}
              {proxyStatus.system_proxy.url ? (
                <>
                  To use it, enter <code>{proxyStatus.system_proxy.url}</code>{" "}
                  and press Save.
                </>
              ) : (
                <>To use a proxy, enter its address and press Save.</>
              )}
            </p>
          )}
          {proxyStatus?.enabled && (
            <p className="privacy-muted" data-testid="proxy-status">
              {proxyStatus.reachable === true
                ? "● Proxy reachable — requests go through it, except those listed as not covered."
                : proxyStatus.reachable === false
                  ? "● Proxy NOT reachable — requests will FAIL (there is no direct fallback). Start Tor, or clear the field."
                  : "Proxy configured."}
            </p>
          )}
          {proxyStatus?.enabled &&
            proxyStatus.remote_dns &&
            (proxyStatus.needs_confirmation ||
              (confirmed !== null && confirmed === proxyStatus.url)) && (
              <label className="privacy-muted" data-testid="proxy-confirm">
                <input
                  type="checkbox"
                  checked={confirmed !== null && confirmed === proxyStatus.url}
                  disabled={proxyBusy}
                  onChange={(e) => void setConfirmation(e.target.checked)}
                />{" "}
                This proxy cannot reach my local network. Froglips can't see
                where a site leads when the proxy looks up names, so web tools,
                and MCP sign-in at another site, use a proxy other than Tor
                only after this confirmation.
              </label>
            )}
          {proxyMsg && <p className="privacy-muted">{proxyMsg}</p>}
          {(proxyStatus?.not_covered?.length ?? 0) > 0 && (
            <p className="privacy-muted" data-testid="proxy-not-covered">
              Not covered yet — these still connect directly:{" "}
              {proxyStatus!.not_covered.join("; ")}.
            </p>
          )}
          <p className="privacy-muted">
            Programs Froglips starts (the Ollama service, the Hugging Face
            downloader, llmpm installs and local MCP servers) get the proxy when
            they start and use it only if they support it; Froglips asks you to
            confirm before a local MCP server starts with the proxy on. While the field
            is blank, these programs, shell commands and code the agent runs,
            and the Native engine's own downloader follow their own proxy
            settings: one in the environment and, for Python programs such as
            the Hugging Face downloader, the one in macOS network settings.
            Whether or not a proxy is set, the MLX
            server looks nothing up online and loads only models already
            downloaded, and llmpm serve runs offline too. A
            program that was already running keeps the setting it started with
            until it restarts. The Ollama service Froglips started keeps running
            after Froglips quits; Froglips restarts it when the proxy setting
            changes and at its next launch if the setting differs. An Ollama
            service started another way, such as the Ollama app, keeps its own
            setting until it has been quit and started again. Ollama Cloud
            models are answered through that service, so while a proxy is set
            Froglips asks once per session before sending to them through a
            service that does not use it, and refuses when nobody can answer.
          </p>
          <p className="privacy-muted">
            Honest scope: this hides your IP from the sites these requests
            reach. It does NOT make you untraceable — authenticated cloud APIs
            still log your account + content, and the browser tool can still be
            fingerprinted. For real privacy, keep inference local.
          </p>
        </section>

        <section className="privacy-section">
          <h3>Agent activity</h3>
          <p className="privacy-muted">
            A record of the agent&apos;s tool calls, kept on this Mac (about
            the newest 50,000) and not sent anywhere.
          </p>
          <AuditLog />
        </section>
        </div>
      </div>
    </div>
  );
}
