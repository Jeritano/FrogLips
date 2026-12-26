import { useCallback, useEffect, useState } from "react";
import { abbrev, relTimeEpoch as relTime } from "../../lib/format";
import { api } from "../../lib/tauri-api";
import {
  useSettingsGetter,
  useUpdateSettings,
} from "../../contexts/SettingsContext";
import type { CustomBackend } from "../../types";
import { Button, Input, Spinner, Badge } from "../ui";
import { Download, Heart, Check } from "lucide-react";

const MS_INFERENCE_BASE = "https://api-inference.modelscope.cn/v1";

interface MsModel {
  repo: string; // org/name
  name: string;
  org: string;
  downloads: number;
  stars: number;
  last_updated: number; // epoch seconds (0 if unknown)
  task: string | null;
  support_api_inference: boolean;
  avatar: string | null; // org logo URL
  cover: string | null; // optional banner URL
}

/** Loaded card images by address, shared by every card that shows the same org
 *  avatar. Bounded so a long browsing session does not keep every picture. */
const imageCache = new Map<string, Promise<string | null>>();
const IMAGE_CACHE_MAX = 300;
const SEARCH_DELAY_MS = 300;

function loadImage(url: string): Promise<string | null> {
  let p = imageCache.get(url);
  if (!p) {
    p = api.modelscopeImage(url).catch(() => {
      // Forget a failure, so the picture is tried again next time.
      imageCache.delete(url);
      return null;
    });
    if (imageCache.size >= IMAGE_CACHE_MAX) {
      const oldest = imageCache.keys().next().value;
      if (oldest !== undefined) imageCache.delete(oldest);
    }
    imageCache.set(url, p);
  }
  return p;
}

/** A ModelScope image, loaded through the app. `null` until it arrives or
 *  when it cannot be loaded. */
function useMsImage(url: string | null): string | null {
  const [data, setData] = useState<string | null>(null);
  useEffect(() => {
    setData(null);
    if (!url) return;
    let live = true;
    void loadImage(url).then((d) => {
      if (live) setData(d);
    });
    return () => {
      live = false;
    };
  }, [url]);
  return data;
}

/** Org avatar with graceful fallback to the initial-letter chip. */
function MsAvatar({ src, initial }: { src: string | null; initial: string }) {
  const data = useMsImage(src);
  const [broken, setBroken] = useState(false);
  if (!data || broken) {
    return (
      <div className="hfl-avatar" aria-hidden>
        {initial}
      </div>
    );
  }
  return (
    <img
      className="hfl-avatar-img"
      src={data}
      alt=""
      onError={() => setBroken(true)}
    />
  );
}

function MsCover({ src }: { src: string }) {
  const data = useMsImage(src);
  return data ? <img className="hfl-cover" src={data} alt="" /> : null;
}

/**
 * ModelScope source for the Model Browser. Browses ModelScope's text-gen
 * catalog (the `dolphin` search API) as cards matching the HF layout, and —
 * for models flagged `SupportApiInference` — registers ModelScope's
 * OpenAI-compatible inference endpoint as a custom backend so the model is
 * usable in chat. Requires a ModelScope API token (from
 * modelscope.cn → Access Tokens), kept in session only (the Rust side stores
 * it in the Keychain once a backend is registered).
 */
export function ModelScopeBrowserTab({ query }: { query: string }) {
  const [models, setModels] = useState<MsModel[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [connected, setConnected] = useState<string | null>(null);
  const getSettings = useSettingsGetter();
  const updateSettings = useUpdateSettings();

  // Reload when the shared Model Browser query changes, once typing pauses.
  // An answer for a query that is no longer current is dropped.
  // Through Rust: the proxy applies, and ModelScope's API sends no CORS headers.
  useEffect(() => {
    let live = true;
    setLoading(true);
    const load = async () => {
      setErr(null);
      try {
        const found = await api.modelscopeSearch(query);
        if (live) setModels(found);
      } catch (e) {
        if (!live) return;
        setErr(e instanceof Error ? e.message : "couldn't reach ModelScope");
        setModels([]);
      } finally {
        if (live) setLoading(false);
      }
    };
    const timer = setTimeout(() => void load(), query ? SEARCH_DELAY_MS : 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);

  const connect = useCallback(
    async (m: MsModel) => {
      const repo = m.repo;
      if (!token.trim()) {
        setErr(
          "Enter your ModelScope API token first (modelscope.cn → Access Tokens).",
        );
        return;
      }
      setBusy(repo);
      setErr(null);
      try {
        const settings = await getSettings();
        const existing: CustomBackend[] = settings.custom_backends ?? [];
        const cb: CustomBackend = {
          id: `modelscope-${repo}`,
          name: `ModelScope · ${m.name}`,
          base_url: MS_INFERENCE_BASE,
          model: repo,
          api_key: token.trim(),
          allow_lan: false,
        };
        await updateSettings({
          custom_backends: [...existing.filter((b) => b.id !== cb.id), cb],
        });
        setConnected(repo);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(null);
      }
    },
    [token, getSettings, updateSettings],
  );

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
      }}
      data-testid="modelscope-tab"
    >
      {/* Token row */}
      <div
        style={{
          display: "flex",
          gap: "var(--space-2)",
          padding: "var(--space-3)",
          borderBottom: "1px solid var(--border-subtle)",
          alignItems: "center",
        }}
      >
        <Input
          type="password"
          placeholder="ModelScope API token (modelscope.cn → Access Tokens)"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          data-testid="modelscope-token"
        />
        <span
          style={{
            fontSize: "var(--fs-2xs)",
            color: "var(--text-3)",
            whiteSpace: "nowrap",
          }}
        >
          kept in Keychain on connect (else in a file only you can read)
        </span>
      </div>

      {err && (
        <div
          style={{
            padding: "var(--space-2) var(--space-3)",
            color: "var(--warn-fg)",
            fontSize: "var(--fs-xs)",
          }}
        >
          {err}
        </div>
      )}

      {loading && models.length === 0 ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "var(--space-2)",
            color: "var(--text-2)",
            padding: "var(--space-5)",
          }}
        >
          <Spinner /> Loading ModelScope catalog…
        </div>
      ) : (
        <div className="hfl-grid" data-testid="modelscope-grid">
          {models.map((m) => {
            const repo = m.repo;
            const initial = (m.org?.[0] ?? m.name[0] ?? "?").toUpperCase();
            const task = m.task;
            const updated = relTime(m.last_updated);
            const isConnected = connected === repo;
            return (
              <div className="hfl-card" key={repo}>
                {m.cover && <MsCover src={m.cover} />}
                <div className="hfl-card-head">
                  <MsAvatar src={m.avatar} initial={initial} />
                  <div className="hfl-card-id" title={repo}>
                    {repo}
                  </div>
                </div>
                <div className="hfl-card-chips">
                  {task && (
                    <span className="hfl-pipeline">
                      {task.replace(/-/g, " ")}
                    </span>
                  )}
                  {m.support_api_inference && (
                    <span className="hfl-lib-pill">API</span>
                  )}
                </div>
                <div className="hfl-card-foot">
                  <span className="hfl-updated">
                    {updated ? `Updated ${updated}` : "—"}
                  </span>
                  <span className="hfl-stats">
                    <span title="Downloads">
                      <Download size={12} /> {abbrev(m.downloads)}
                    </span>
                    <span title="Stars" style={{ marginLeft: 8 }}>
                      <Heart size={12} /> {abbrev(m.stars)}
                    </span>
                  </span>
                </div>
                <div className="hfl-card-actions">
                  {isConnected ? (
                    <Button size="sm" variant="secondary" disabled>
                      In chat <Check size={14} />
                    </Button>
                  ) : m.support_api_inference ? (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => void connect(m)}
                      disabled={busy !== null}
                      aria-busy={busy === repo}
                    >
                      {busy === repo ? (
                        <Spinner label="Connecting" />
                      ) : (
                        "Use in chat"
                      )}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void api.openExternal(
                          `https://modelscope.cn/models/${repo}`,
                        )
                      }
                    >
                      Open ↗
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
          {!loading && models.length === 0 && (
            <div style={{ color: "var(--text-3)", padding: "var(--space-4)" }}>
              No models found.
            </div>
          )}
        </div>
      )}

      {connected && (
        <div
          style={{
            padding: "var(--space-2) var(--space-3)",
            borderTop: "1px solid var(--border-subtle)",
            fontSize: "var(--fs-xs)",
            color: "var(--text-2)",
          }}
          role="status"
        >
          <Badge tone="success">connected</Badge> {connected} — pick it in the
          chat model picker.
        </div>
      )}
    </div>
  );
}
