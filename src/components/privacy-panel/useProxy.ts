import { useState } from "react";
import { api, type ProxyStatus } from "../../lib/tauri-api";

/** The proxy (Tor/SOCKS) the app's requests go through: its field, whether it
 *  answers, and the Save and Test buttons. `load` reads what is saved. */
export function useProxy() {
  // `url` is the editable input; `status` is the live state of whatever is
  // currently saved.
  const [url, setUrl] = useState("");
  const [status, setStatus] = useState<ProxyStatus | null>(null);
  // The saved proxy URL the user confirmed cannot reach their local network.
  const [confirmed, setConfirmed] = useState<string | null>(null);
  // What is under way; its buttons are off meanwhile.
  const [doing, setDoing] = useState<"save" | "test" | "confirm" | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  // Silent refresh for on-open / after-save (no message spam).
  const refreshStatus = async () => {
    try {
      setStatus(await api.webProxyStatus());
    } catch {
      setStatus(null);
    }
  };

  /** Whether the user says the saved proxy cannot reach their network. */
  async function setConfirmation(on: boolean) {
    const saved = status?.url ?? null;
    setDoing("confirm");
    try {
      await api.settingsSet({ web_proxy_confirmed: on ? saved : null });
      setConfirmed(on ? saved : null);
      await refreshStatus();
    } catch (e) {
      setMsg(`Couldn't save: ${e}`);
    } finally {
      setDoing(null);
    }
  }

  // Test button: ALWAYS reports a result so the click is never silent —
  // reachable / not reachable / no proxy saved / error.
  async function test() {
    setDoing("test");
    setMsg("Checking…");
    try {
      const st = await api.webProxyStatus();
      setStatus(st);
      if (!st.enabled) {
        setMsg(
          url.trim()
            ? "No proxy saved yet — click Save first, then Test."
            : "No proxy configured — requests go out directly.",
        );
      } else if (st.reachable === true) {
        setMsg(
          `● Reachable — ${st.url} is answering. Requests go through it, except those listed as not covered.`,
        );
      } else {
        setMsg(
          `● NOT reachable — ${st.url ?? "the proxy"} isn't answering on its port. Requests fail (there is no direct fallback). Start Tor (SOCKS 9050) or fix the URL.`,
        );
      }
    } catch (e) {
      setMsg(`Couldn't check proxy status: ${e}`);
    } finally {
      setDoing(null);
    }
  }

  async function save() {
    setDoing("save");
    setMsg(null);
    try {
      await api.settingsSet({ web_proxy: url.trim() || null });
      // Saving here is the user's choice that ends a pause from unreadable settings.
      let resumeNote = "";
      if (status?.held) {
        try {
          await api.webProxyResume();
        } catch (e) {
          resumeNote = ` Note: ${e}.`;
        }
      }
      await refreshStatus();
      setMsg(
        (url.trim()
          ? "Saved. New requests go through the proxy. The Ollama service Froglips started restarts with it; other programs already running keep the setting they started with until they restart."
          : "Proxy disabled — requests go out directly.") + resumeNote,
      );
    } catch (e) {
      setMsg(`Couldn't save: ${e}`);
    } finally {
      setDoing(null);
    }
  }

  async function load() {
    try {
      const s = await api.settingsGet();
      setUrl(s.web_proxy ?? "");
      setConfirmed(s.web_proxy_confirmed ?? null);
    } catch {
      setUrl("");
    }
    void refreshStatus();
  }

  return {
    url,
    setUrl,
    status,
    confirmed: confirmed !== null && confirmed === status?.url,
    busy: doing !== null,
    saving: doing === "save",
    msg,
    load,
    save,
    test,
    setConfirmation,
  };
}

export type Proxy = ReturnType<typeof useProxy>;
