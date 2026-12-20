import { useEffect, useRef, useState } from "react";
import { ShieldCheck, Lock, Cloud, X } from "lucide-react";
import { useModalA11y } from "../lib/use-modal-a11y";
import { api, type ProxyStatus } from "../lib/tauri-api";
import { AuditLog } from "./AuditLog";

/* ── Privacy & safety panel ─────────────────────────────────────────────────
 *
 * Makes the (extensive) local-first + agent-sandbox posture VISIBLE — a calm,
 * confident trust surface, not a nag. Shows whether the session is 100% local,
 * what the agent can touch (workspace), what is always blocked (credential /
 * system / SSRF gates), and the local-only agent activity log. Self-contained:
 * reads serverStatus + workspace on open; no prop threading.
 *
 * Copy mirrors the real gates documented in SECURITY.md. Read-only.
 */

const LOCAL_BACKENDS = new Set(["ollama", "mlx", "native"]);

export function PrivacyPanel({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open, onClose, containerRef: ref });

  const [backend, setBackend] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<string | null>(null);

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
          ? "Saved. New requests go through the proxy. Programs already running, such as the Ollama service or the MLX server, keep the setting they started with until they restart."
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
        const s = await api.serverStatus();
        setBackend(s.running ? s.backend : null);
      } catch {
        setBackend(null);
      }
      try {
        setWorkspace(await api.agentGetWorkspace());
      } catch {
        setWorkspace(null);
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

  // No running model, or a local backend → nothing leaves the machine.
  const isLocal = backend == null || LOCAL_BACKENDS.has(backend);

  return (
    <div
      className="dashboard-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Privacy and safety"
      data-testid="privacy-panel"
      ref={ref}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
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
          <div className={`privacy-trust ${isLocal ? "is-local" : "is-cloud"}`}>
          {isLocal ? (
            <>
              <Lock size={16} aria-hidden="true" />
              <span>
                <strong>100% local.</strong> Your prompts, files, memory, and
                chat history never leave this Mac. No accounts, no telemetry.
              </span>
            </>
          ) : (
            <>
              <Cloud size={16} aria-hidden="true" />
              <span>
                <strong>Cloud model active ({backend}).</strong> Only the
                messages you send to it leave your Mac — your files, memory, and
                history stay local.
              </span>
            </>
          )}
        </div>

        <section className="privacy-section">
          <h3>What the agent can touch</h3>
          <p className="privacy-scope">
            Workspace:{" "}
            <code>{workspace ?? "full filesystem (no workspace set)"}</code>
            {workspace
              ? " — file reads and writes are confined to this folder."
              : " — set a workspace to confine file access to one folder."}
          </p>
          <p className="privacy-muted">
            Every write, delete, shell command, and outbound network call is
            gated behind an explicit confirmation before it runs.
          </p>
        </section>

        <section className="privacy-section">
          <h3>Always blocked — even with your approval</h3>
          <ul className="privacy-list">
            <li>
              SSH / GPG / AWS keys, the macOS Keychain, and browser-saved
              credentials
            </li>
            <li>
              <code>.env</code> files, <code>credentials</code>, and Froglips'
              own secret store
            </li>
            <li>
              System dirs (<code>/etc</code>, <code>/System</code>), launch
              agents, and shell startup files
            </li>
            <li>
              Internal / loopback / cloud-metadata network addresses
              (SSRF-pinned)
            </li>
          </ul>
          <p className="privacy-muted">
            Path checks are case-insensitive, and untrusted text from the web,
            files, and tools is fenced as DATA so it can't hijack the agent.
          </p>
        </section>

        <section className="privacy-section">
          <h3>Outbound proxy</h3>
          <p className="privacy-muted">
            Send the app's requests to the internet through a proxy — typically
            Tor: web tools and the browser tool, cloud model APIs and custom
            backends, the Hugging Face, ModelScope and Ollama catalogs, and the
            updater. Use{" "}
            <code>socks5h://127.0.0.1:9050</code>: the <code>h</code> has the
            proxy look up site names, so this Mac never does. With plain{" "}
            <code>socks5://</code> names are looked up here. Loopback is never
            proxied, so local Ollama/MLX keep working.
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
                where a site leads when the proxy looks up names, so web tools
                use a proxy other than Tor only after this confirmation.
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
            downloader and llmpm) get the proxy when they start and use it only
            if they support it. While a proxy is set, the MLX server looks
            nothing up online and loads only models already downloaded. A
            program that was already running keeps the setting it started with
            until it restarts. The Ollama service keeps running after Froglips
            quits, so it picks up a new setting only once it has been quit and
            started again.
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
            Every tool call the agent has made — stored locally, never sent
            anywhere.
          </p>
          <AuditLog />
        </section>
        </div>
      </div>
    </div>
  );
}
