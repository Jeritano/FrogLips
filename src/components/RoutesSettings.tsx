import { useEffect, useMemo, useState } from "react";
import { Copy, Plus, Trash2, X } from "lucide-react";
import type { ModelEntry, ServerStatus } from "../types";
import { api } from "../lib/tauri-api";
import {
  isCloudModel,
  modelPlacePhrase,
  modelPlaceTag,
} from "../lib/model-locality";
import { loadAllPresets } from "../lib/agent-presets";
import {
  createConfig,
  deleteConfig,
  duplicateConfig,
  getActiveConfigId,
  loadConfigs,
  routeChatMessage,
  setActiveConfigId,
  updateConfig,
  type ChatRoute,
  type RouteDecision,
} from "../lib/chat-router";
import { useTwoClickConfirm } from "../lib/use-two-click-confirm";

/** The router keeps no more than this many; further ones are not saved. */
const MAX_ROUTES = 24;
const MAX_CONFIGS = 24;

/** A box whose text is stored as a list. Keeps what is typed as typed (a comma,
 *  a space, a new empty line) and hands on only the finished items. */
function ListInput({
  as: Box,
  items,
  split,
  join,
  onChange,
  ...rest
}: {
  as: "input" | "textarea";
  items: string[];
  split: string;
  join: string;
  onChange: (items: string[]) => void;
  className: string;
  placeholder: string;
  rows?: number;
}) {
  const parse = (text: string) =>
    text
      .split(split)
      .map((s) => s.trim())
      .filter(Boolean);
  const stored = items.join(join);
  const [text, setText] = useState(stored);
  return (
    <Box
      {...rest}
      value={parse(text).join(join) === stored ? text : stored}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parse(e.target.value));
      }}
      onBlur={() => setText(stored)}
    />
  );
}

/** Open to begin with when there are notes; after that only the user opens or
 *  closes it, so emptying the text does not shut the box being typed in. */
function Notes({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const [startOpen] = useState(!!value);
  return (
    <details className="routes-notes" open={startOpen}>
      <summary>Notes</summary>
      <textarea
        rows={2}
        placeholder="Why / when to use this configuration…"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </details>
  );
}

/**
 * Editor for the multi-model router's CONFIGURATIONS + routes.
 *
 * A configuration is a named, note-able bundle of routes ("Hybrid cloud+local",
 * "All-local private", …). The active config drives chat routing. Each route
 * binds a model/backend/Role to a "when to use" description, optional keyword
 * fast-path triggers, and optional example utterances (embedded into a
 * prototype for the semantic stage). The Test box runs the real router so the
 * user can see + calibrate which route a message would take.
 */
export function RoutesSettings({
  status,
  onClose,
}: {
  status: ServerStatus | null;
  /** Shows a close button; left out where the panel is part of a window. */
  onClose?: () => void;
}) {
  const [configs, setConfigs] = useState(() => loadConfigs());
  const [activeId, setActiveId] = useState<string | null>(() =>
    getActiveConfigId(),
  );
  const [models, setModels] = useState<ModelEntry[]>([]);
  const presets = loadAllPresets();
  const confirmer = useTwoClickConfirm();
  const configsFull = configs.length >= MAX_CONFIGS;

  const active = useMemo(
    () => configs.find((c) => c.id === activeId) ?? configs[0] ?? null,
    [configs, activeId],
  );

  useEffect(() => {
    let cancelled = false;
    api
      .listAllModels()
      .then((m) => {
        if (!cancelled) setModels([...m.mlx, ...m.ollama, ...(m.native ?? [])]);
      })
      .catch(() => {
        /* dropdowns fall back to a free-text pin */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** Re-read storage after a CRUD op so state matches what the router sees. */
  function refresh() {
    setConfigs(loadConfigs());
    setActiveId(getActiveConfigId());
  }

  function switchTo(id: string) {
    setActiveConfigId(id);
    setActiveId(id);
  }

  function newConfig() {
    createConfig("New configuration");
    refresh();
  }

  function patchActive(
    patch: Partial<{ label: string; notes: string; routes: ChatRoute[] }>,
  ) {
    if (!active) return;
    updateConfig(active.id, patch);
    refresh();
  }

  function updateRoute(routeId: string, patch: Partial<ChatRoute>) {
    if (!active) return;
    patchActive({
      routes: active.routes.map((r) =>
        r.id === routeId ? { ...r, ...patch } : r,
      ),
    });
  }

  function addRoute() {
    if (!active) return;
    const route: ChatRoute = {
      id: `route-${crypto.randomUUID().slice(0, 8)}`,
      label: "New route",
      whenToUse: "",
      model: "",
      backend: "ollama",
      preset: null,
    };
    patchActive({ routes: [...active.routes, route] });
  }

  function removeRoute(routeId: string) {
    if (!active) return;
    patchActive({ routes: active.routes.filter((r) => r.id !== routeId) });
  }

  function setDefaultRoute(routeId: string) {
    if (!active) return;
    patchActive({
      routes: active.routes.map((r) => ({ ...r, isDefault: r.id === routeId })),
    });
  }

  return (
    <div className="routes-panel">
      <div className="routes-panel-head">
        <span className="routes-panel-title">Router configurations</span>
        {onClose && (
          <button
            type="button"
            className="wf-form-close"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={16} />
          </button>
        )}
      </div>

      {/* ── Configuration switcher + actions ── */}
      <div className="routes-config-bar">
        <select
          className="routes-config-select"
          value={active?.id ?? ""}
          onChange={(e) => switchTo(e.target.value)}
          disabled={configs.length === 0}
        >
          {configs.length === 0 && <option value="">No configurations</option>}
          {configs.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="routes-config-action"
          onClick={newConfig}
          disabled={configsFull}
          title={
            configsFull
              ? `At most ${MAX_CONFIGS} configurations`
              : "New configuration"
          }
        >
          <Plus size={14} /> New
        </button>
        <button
          type="button"
          className="routes-config-action"
          onClick={() => {
            if (active) {
              duplicateConfig(active.id);
              refresh();
            }
          }}
          disabled={!active || configsFull}
          title="Duplicate this configuration"
        >
          <Copy size={14} /> Duplicate
        </button>
        <button
          type="button"
          className="routes-config-action danger"
          onClick={() => {
            if (active)
              confirmer.request(`config:${active.id}`, () => {
                deleteConfig(active.id);
                refresh();
              });
          }}
          disabled={!active}
          title="Delete this configuration"
        >
          <Trash2 size={14} />{" "}
          {confirmer.armed === `config:${active?.id}` ? "Delete?" : "Delete"}
        </button>
      </div>

      {!active ? (
        <p className="routes-empty">
          No configurations yet — click <strong>New</strong> to create one.
        </p>
      ) : (
        <>
          {/* Rename + notes for the active config */}
          <input
            className="routes-config-name"
            value={active.label}
            placeholder="Configuration name"
            onChange={(e) => patchActive({ label: e.target.value })}
          />
          <Notes
            key={active.id}
            value={active.notes ?? ""}
            onChange={(notes) => patchActive({ notes })}
          />

          <p className="routes-panel-hint">
            Auto-route picks the best-fit route per message: keyword fast-path →
            semantic match (from utterances) → LLM classifier → default. Fast
            multi-model routing works best with Ollama (loads on demand) and
            cloud backends. Mark one route as the default fallback.
          </p>

          {active.routes.length === 0 && (
            <p className="routes-empty">
              No routes yet — add one to start auto-routing.
            </p>
          )}

          <div className="routes-list">
            {active.routes.map((r) => (
              <div key={r.id} className="route-card">
                <div className="route-card-row">
                  <input
                    className="route-label-input"
                    value={r.label}
                    placeholder="Label (e.g. Coder)"
                    onChange={(e) =>
                      updateRoute(r.id, { label: e.target.value })
                    }
                  />
                  <label className="route-default">
                    <input
                      type="radio"
                      name={`route-default-${active.id}`}
                      checked={r.isDefault === true}
                      onChange={() => setDefaultRoute(r.id)}
                    />
                    default
                  </label>
                  <button
                    type="button"
                    className="wf-btn"
                    onClick={() =>
                      confirmer.request(`route:${r.id}`, () =>
                        removeRoute(r.id),
                      )
                    }
                    title="Remove route"
                  >
                    {confirmer.armed === `route:${r.id}` ? (
                      "Remove?"
                    ) : (
                      <X size={14} />
                    )}
                  </button>
                </div>
                <textarea
                  className="route-when-input"
                  rows={2}
                  value={r.whenToUse}
                  placeholder="When to use… (e.g. questions about code, debugging, programming)"
                  onChange={(e) =>
                    updateRoute(r.id, { whenToUse: e.target.value })
                  }
                />
                <ListInput
                  as="input"
                  className="route-kw-input"
                  items={r.keywords ?? []}
                  split=","
                  join=", "
                  placeholder="Keywords for instant routing (comma-separated, optional)"
                  onChange={(keywords) => updateRoute(r.id, { keywords })}
                />
                <ListInput
                  as="textarea"
                  className="route-utt-input"
                  rows={2}
                  items={r.utterances ?? []}
                  split={"\n"}
                  join={"\n"}
                  placeholder="Example messages for semantic routing — one per line (e.g. 'fix this stack trace')"
                  onChange={(utterances) => updateRoute(r.id, { utterances })}
                />
                <div className="route-card-row">
                  <select
                    className="route-model-select"
                    value={r.model ? `${r.backend}::${r.model}` : ""}
                    onChange={(e) => {
                      const v = e.target.value;
                      const sep = v.indexOf("::");
                      if (sep < 0) return;
                      const backend = (v.slice(0, sep) ||
                        "ollama") as ChatRoute["backend"];
                      updateRoute(r.id, { backend, model: v.slice(sep + 2) });
                    }}
                  >
                    <option value="">Pick a model…</option>
                    {models.map((m) => (
                      <option
                        key={`${m.backend}::${m.id}`}
                        value={`${m.backend}::${m.id}`}
                      >
                        {isCloudModel(m.backend, m.id) ? "☁ " : ""}
                        {m.id} ({m.backend === "native" ? "built-in engine" : m.backend}
                        {modelPlaceTag(m.backend, m.id)
                          ? `, ${modelPlaceTag(m.backend, m.id)}`
                          : ""}
                        )
                      </option>
                    ))}
                    {r.model && !models.some((m) => m.id === r.model) && (
                      <option value={`${r.backend}::${r.model}`}>
                        {isCloudModel(r.backend, r.model) ? "☁ " : ""}
                        {r.model} ({r.backend})
                      </option>
                    )}
                  </select>
                  <select
                    className="route-preset-select"
                    value={r.preset ?? ""}
                    onChange={(e) =>
                      updateRoute(r.id, { preset: e.target.value || null })
                    }
                  >
                    <option value="">No role</option>
                    {presets.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ))}
          </div>

          <button
            type="button"
            className="wf-btn wf-btn-primary"
            onClick={addRoute}
            disabled={active.routes.length >= MAX_ROUTES}
            title={
              active.routes.length >= MAX_ROUTES
                ? `At most ${MAX_ROUTES} routes`
                : undefined
            }
            style={{ marginTop: 8 }}
          >
            + Add route
          </button>

          {/* ── Test routing ── */}
          <RouteTester status={status} routes={active.routes} />
        </>
      )}
    </div>
  );
}

/** Live "what would this route to?" tester for the active config. */
function RouteTester({
  status,
  routes,
}: {
  status: ServerStatus | null;
  routes: ChatRoute[];
}) {
  const [q, setQ] = useState("");
  const [result, setResult] = useState<RouteDecision | "none" | null>(null);
  const [busy, setBusy] = useState(false);

  async function run() {
    if (!q.trim() || routes.length === 0) return;
    setBusy(true);
    setResult(null);
    try {
      const st: ServerStatus = status ?? {
        running: false,
        ready: false,
        model: null,
        backend: "ollama",
        host: "127.0.0.1",
        port: 11434,
      };
      const d = await routeChatMessage(q, routes, {
        status: st,
        stickyRouteId: null,
      });
      setResult(d ?? "none");
    } catch {
      setResult("none");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="routes-tester">
      <span className="routes-tester-title">Test routing</span>
      <span className="routes-tester-hint" data-testid="routes-tester-target">
        {status?.model
          ? `The classifier step uses ${status.model}, which ${modelPlacePhrase(
              status.backend,
              status.model,
            )}${
              isCloudModel(status.backend, status.model)
                ? "; skipped when any route may run on this Mac"
                : ""
            }.`
          : "No model is running, so only keywords and example messages are tested."}
      </span>
      <div className="routes-tester-row">
        <input
          value={q}
          placeholder="Type a message to see which route it takes…"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) void run();
          }}
        />
        <button
          type="button"
          className="wf-btn"
          onClick={run}
          disabled={busy || !q.trim() || routes.length === 0}
        >
          {busy ? "Testing…" : "Test"}
        </button>
      </div>
      {result === "none" && (
        <div className="routes-tester-result none">No route matched.</div>
      )}
      {result && result !== "none" && (
        <div className="routes-tester-result">
          → <strong>{result.label}</strong> · <code>{result.model}</code>
          <span className="route-method"> · {result.method}</span>
          {result.reason && (
            <span className="routes-tester-reason"> — {result.reason}</span>
          )}
        </div>
      )}
    </div>
  );
}
