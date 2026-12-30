import type { Proxy } from "./useProxy";

/** The proxy field, how the proxy is doing, and what does not go through it. */
export function ProxySection({ proxy }: { proxy: Proxy }) {
  const { url, setUrl, status, confirmed, busy, saving, msg } = proxy;
  return (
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
          value={url}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => setUrl(e.target.value)}
          aria-label="Egress proxy URL"
        />
        <button
          type="button"
          className="privacy-proxy-save is-primary"
          onClick={() => void proxy.save()}
          disabled={busy}
        >
          {saving ? "Saving…" : "Save"}
        </button>
        <button
          type="button"
          className="privacy-proxy-save"
          onClick={() => void proxy.test()}
          disabled={busy}
        >
          Test
        </button>
      </div>
      {status?.held && (
        <p className="privacy-muted" role="alert" data-testid="proxy-held">
          ● Paused: {status.held}. Enter your proxy, or leave the field
          blank to connect directly, then press Save.
        </p>
      )}
      {status && !status.enabled && status.system_proxy && (
        <p className="privacy-muted" data-testid="proxy-system">
          macOS network settings use {status.system_proxy.label}.
          Froglips' own requests do not: with this field blank they go out
          directly, and fail on a network that only lets traffic out
          through that proxy.{" "}
          {status.system_proxy.url ? (
            <>
              To use it, enter <code>{status.system_proxy.url}</code>{" "}
              and press Save.
            </>
          ) : (
            <>To use a proxy, enter its address and press Save.</>
          )}
        </p>
      )}
      {status?.enabled && (
        <p className="privacy-muted" data-testid="proxy-status">
          {status.reachable === true
            ? "● Proxy reachable — requests go through it, except those listed as not covered."
            : status.reachable === false
              ? "● Proxy NOT reachable — requests will FAIL (there is no direct fallback). Start Tor, or clear the field."
              : "Proxy configured."}
        </p>
      )}
      {status?.enabled &&
        status.remote_dns &&
        (status.needs_confirmation || confirmed) && (
          <label className="privacy-muted" data-testid="proxy-confirm">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={busy}
              onChange={(e) => void proxy.setConfirmation(e.target.checked)}
            />{" "}
            This proxy cannot reach my local network. Froglips can't see
            where a site leads when the proxy looks up names, so web tools,
            and MCP sign-in at another site, use a proxy other than Tor only
            after this confirmation.
          </label>
        )}
      {msg && <p className="privacy-muted">{msg}</p>}
      {(status?.not_covered?.length ?? 0) > 0 && (
        <p className="privacy-muted" data-testid="proxy-not-covered">
          Not covered yet — these still connect directly:{" "}
          {status!.not_covered.join("; ")}.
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
  );
}
