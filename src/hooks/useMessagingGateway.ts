/* ── useMessagingGateway ─────────────────────────────────────────────────────
 *
 * Mounted once (in App). Bridges the Rust multi-channel messaging gateway to the
 * agent loop:
 *   • starts/stops each channel's Rust gateway as its enable flag toggles
 *   • listens for `messaging://inbound` events from any channel
 *   • runs the agent for each accepted message under the SAFE_REMOTE_TOOLS policy
 *     (read-only tools, unattended-deny confirmation, no outbound requests) and
 *     replies via messagingSend
 *
 * Remote input is untrusted: runs are double-locked (allowlist enforced Rust-side
 * + safe-tools allowlist + deny-all confirm) and bounded (short iteration cap,
 * per-run deadline, capped queue, rolling per-conversation history). Messages
 * are processed serially. Turning a channel off or removing a sender drops its
 * queued messages, stops its running run, and forgets its history.
 */

import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../lib/tauri-api";
import { useSettingsField } from "../contexts/SettingsContext";
import { SAFE_REMOTE_TOOLS, REMOTE_RUN_SYSTEM_NOTE } from "../lib/messaging-policy";
import {
  QUEUE_CAP,
  RUN_DEADLINE_MS,
  pruneQueue,
  senderStillAllowed,
  type Inbound,
} from "../lib/messaging-gateway-core";
import { fenceUntrustedData } from "../lib/agent-loop/untrusted-fence";
import { logDiag } from "../lib/diagnostics";
import type { McpServerConfig, Message, MessagingConfig, ServerStatus } from "../types";
import type { AgentBackend } from "../lib/agent-loop/types";

const HISTORY_CAP = 20;
const MAX_ITERS = 12;
const CHANNELS = [
  "telegram",
  "matrix",
  "discord",
  "slack",
  "mattermost",
  "email",
] as const;

/** Abort reasons that decide what (if anything) the requester is told. */
const REVOKED = "revoked";
const DEADLINE = "deadline";
const UNMOUNTED = "unmounted";

type RunAgentLoop = typeof import("../lib/agent-loop").runAgentLoop;
/** Run options plus the shared egress policy. Remote runs are unattended, so
 *  requests to hosts the user did not name are denied. */
type RemoteRunOptions = Parameters<RunAgentLoop>[0] & {
  egressPolicy?: { mode: "ask" | "deny" | "allow"; allowedHosts?: string[] };
};

function resolveBackend(backend: string | null): AgentBackend {
  return backend === "mlx" ||
    backend === "native" ||
    backend === "custom" ||
    backend === "openrouter"
    ? backend
    : "ollama";
}

/** Stable negative synthetic conversation id from a "channel:target" key (never
 *  collides with the positive autoincrement ids of real conversations). */
function convIdFor(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return -(1_000_000 + (Math.abs(h) % 100_000_000));
}

export function useMessagingGateway(status: ServerStatus | null) {
  const messaging = useSettingsField<MessagingConfig | null | undefined>(
    (s) => s?.messaging,
  );
  // A proxy change must restart running channels so they reconnect through it.
  const webProxy = useSettingsField<string | null | undefined>((s) => s?.web_proxy);
  // Confine remote (unattended) runs to the configured agent workspace when one
  // is set, so a remote read can't range across all of $HOME (sec audit 2026-06).
  const workspaceRoot = useSettingsField<string | null | undefined>(
    (s) => s?.workspace_root,
  );
  const disabledTools = useSettingsField<string[] | null | undefined>(
    (s) => s?.disabled_tools,
  );
  const mcpServers = useSettingsField<McpServerConfig[] | null | undefined>(
    (s) => s?.mcp_servers,
  );
  const workspaceRef = useRef<string | null>(workspaceRoot ?? null);
  workspaceRef.current = workspaceRoot ?? null;
  const disabledRef = useRef<string[]>(disabledTools ?? []);
  disabledRef.current = disabledTools ?? [];
  const mcpRef = useRef<McpServerConfig[]>(mcpServers ?? []);
  mcpRef.current = mcpServers ?? [];
  const statusRef = useRef<ServerStatus | null>(status);
  statusRef.current = status;
  const messagingRef = useRef<MessagingConfig | null | undefined>(messaging);
  messagingRef.current = messaging;
  const histRef = useRef<Map<string, { owner: Inbound; msgs: Message[] }>>(new Map());
  const queueRef = useRef<Inbound[]>([]);
  const drainingRef = useRef(false);
  const currentRef = useRef<{ m: Inbound; ctrl: AbortController } | null>(null);

  // Start / stop each channel as its enable flag changes, and drop or cancel
  // work for channels and senders that are no longer allowed.
  useEffect(() => {
    queueRef.current = pruneQueue(queueRef.current, messaging);
    const cur = currentRef.current;
    if (cur && !senderStillAllowed(messaging, cur.m.channel, cur.m.sender)) {
      cur.ctrl.abort(REVOKED);
    }
    for (const [key, h] of histRef.current) {
      if (!senderStillAllowed(messaging, h.owner.channel, h.owner.sender)) {
        histRef.current.delete(key);
      }
    }

    let cancelled = false;
    (async () => {
      for (const ch of CHANNELS) {
        if (cancelled) return;
        const cfg = (messaging as Record<string, { enabled?: boolean }> | null)?.[ch];
        const enabled = cfg?.enabled === true;
        try {
          if (enabled && (await api.messagingHasToken(ch))) {
            if (cancelled) return;
            await api.messagingStart(ch);
          } else {
            await api.messagingStop(ch);
          }
        } catch (e) {
          if (!cancelled)
            logDiag({
              level: "warn",
              source: "messaging",
              message: `gateway ${ch} start/stop failed`,
              detail: String(e),
            });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [messaging, webProxy]);

  // Subscribe to inbound messages once.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;

    const reply = async (m: Inbound, text: string) => {
      // Re-checked here and again in Rust: a sender removed mid-run gets nothing.
      if (!senderStillAllowed(messagingRef.current, m.channel, m.sender)) return;
      await api.messagingSend(m.channel, m.target, m.sender, text);
    };

    const drain = async () => {
      if (drainingRef.current) return;
      drainingRef.current = true;
      try {
        while (queueRef.current.length > 0 && !disposed) {
          await handleInbound(queueRef.current.shift()!);
        }
      } finally {
        drainingRef.current = false;
      }
    };

    const handleInbound = async (m: Inbound) => {
      if (!senderStillAllowed(messagingRef.current, m.channel, m.sender)) return;
      const st = statusRef.current;
      const key = `${m.channel}:${m.target}`;
      if (!st?.running || !st.model) {
        await reply(
          m,
          "Froglips has no model loaded right now — open the app and load a model, then try again.",
        ).catch(() => undefined);
        return;
      }
      const history = histRef.current.get(key)?.msgs ?? [];
      const convId = convIdFor(key);
      const userMsg: Message = {
        conversation_id: convId,
        role: "user",
        content: fenceUntrustedData(m.text, "remote-chat"),
      };
      const msgs = [...history, userMsg].slice(-HISTORY_CAP);
      const ctrl = new AbortController();
      currentRef.current = { m, ctrl };
      const timer = setTimeout(() => ctrl.abort(DEADLINE), RUN_DEADLINE_MS);
      try {
        const { runAgentLoop } = await import("../lib/agent-loop");
        const opts: RemoteRunOptions = {
          model: st.model,
          messages: msgs,
          conversationId: convId,
          workspaceRoot: workspaceRef.current,
          backend: resolveBackend(st.backend),
          serverStatus: st,
          toolAllowlist: [...SAFE_REMOTE_TOOLS],
          systemPromptOverride: REMOTE_RUN_SYSTEM_NOTE,
          maxIterations: MAX_ITERS,
          computerUseEnabled: false,
          disabledTools: [...disabledRef.current],
          mcpServerConfigs: [...mcpRef.current],
          egressPolicy: { mode: "deny" },
          onUpdate: () => {},
          onStatusChange: () => {},
          requestConfirmation: async () => ({
            approve: false,
            reason: "unattended_denied" as const,
          }),
          signal: ctrl.signal,
        };
        const finalText = await runAgentLoop(opts);
        if (ctrl.signal.aborted) {
          if (ctrl.signal.reason === DEADLINE) {
            await reply(m, "That took too long, so it was stopped.").catch(() => undefined);
          }
          return;
        }
        const answer = (finalText ?? "").trim();
        if (!answer) {
          // Nothing to say: stay silent rather than send a filler reply that
          // another bot could answer.
          logDiag({ level: "info", source: "messaging", message: "remote run produced no reply" });
          return;
        }
        histRef.current.set(key, {
          owner: m,
          msgs: [
            ...msgs,
            { conversation_id: convId, role: "assistant" as const, content: answer },
          ].slice(-HISTORY_CAP),
        });
        await reply(m, answer);
      } catch (e) {
        logDiag({
          level: "warn",
          source: "messaging",
          message: "remote agent run failed",
          detail: String(e),
        });
        if (!ctrl.signal.aborted) {
          await reply(m, "⚠️ Sorry — something went wrong handling that.").catch(
            () => undefined,
          );
        }
      } finally {
        clearTimeout(timer);
        if (currentRef.current?.ctrl === ctrl) currentRef.current = null;
      }
    };

    listen<Inbound>("messaging://inbound", (ev) => {
      if (disposed) return;
      if (queueRef.current.length >= QUEUE_CAP) {
        logDiag({
          level: "warn",
          source: "messaging",
          message: `messaging queue full (${QUEUE_CAP}); a ${ev.payload.channel} message was dropped`,
        });
        return;
      }
      queueRef.current.push(ev.payload);
      void drain();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
      currentRef.current?.ctrl.abort(UNMOUNTED);
      const dropped = queueRef.current.length;
      queueRef.current = [];
      if (dropped > 0) {
        logDiag({
          level: "warn",
          source: "messaging",
          message: `${dropped} queued messaging messages will not be processed after unmount`,
        });
      }
    };
  }, []);
}
