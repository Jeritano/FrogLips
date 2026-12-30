import { useRef } from "react";
import { captureProvenance } from "../../lib/agent-loop/pasted-text";
import type { SteeringMessage } from "../../lib/agent-loop/types";
import { logDiag } from "../../lib/diagnostics";
import { api } from "../../lib/tauri-api";
import type { MessageProvenance } from "../../types";
import { useEvent } from "../useEvent";
import type { ChatSendConfig, CurrentSend } from "./types";

/** Messages waiting for one agent run, which takes them at its next turn. */
export interface SteeringInbox {
  waiting: SteeringMessage[];
  /** The run takes no more messages. */
  close: () => void;
}

/**
 * Messages the user sends to an agent while it works. Only an agent run takes
 * any: a plain reply has no turn between which to read them.
 */
export function useSteering(canSend: () => boolean) {
  const waitingRef = useRef<SteeringMessage[]>([]);
  const openRef = useRef<boolean>(false);

  /** Each run has its own inbox, so guidance for one cannot reach another. */
  const openInbox = (): SteeringInbox => {
    const waiting: SteeringMessage[] = [];
    waitingRef.current = waiting;
    openRef.current = true;
    return {
      waiting,
      close: () => {
        openRef.current = false;
      },
    };
  };

  const injectSteering = useEvent((text: string): boolean => {
    if (!openRef.current || !canSend()) return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    waitingRef.current.push({
      text: trimmed,
      provenance: captureProvenance(trimmed),
    });
    return true;
  });

  return { openInbox, injectSteering };
}

const textOf = (s: SteeringMessage) => (typeof s === "string" ? s : s.text);

/**
 * What becomes of the messages sent to one agent run: handed to it and saved
 * with the chat, or given back to the user when it could not use them.
 */
export function deliverSteering(
  send: CurrentSend,
  waiting: SteeringMessage[],
  ui: Pick<ChatSendConfig, "setMessages" | "onSteeringUnused">,
) {
  // Messages the run took in along the way, and the replies they followed.
  // Saved one after the other, so the chat keeps their order.
  const taken: {
    role: "user" | "assistant";
    text: string;
    id: Promise<number | null>;
  }[] = [];
  const handedOver: SteeringMessage[] = [];
  const saved = new Set<SteeringMessage>();

  const save = (
    role: "user" | "assistant",
    text: string,
    provenance?: MessageProvenance,
  ) => {
    const before = taken[taken.length - 1]?.id ?? Promise.resolve(null);
    const id = before.then(() =>
      api
        .addMessage(
          send.conv.id,
          role,
          text,
          role === "assistant" ? send.status.model : null,
          undefined,
          provenance,
        )
        .catch((err) => {
          logDiag({
            level: "warn",
            source: "agent-loop",
            message: "a message sent to the running agent was not saved",
            detail: err,
          });
          return null;
        }),
    );
    taken.push({ role, text, id });
  };
  const saveMessage = (s: SteeringMessage) =>
    typeof s === "string"
      ? save("user", s)
      : save("user", s.text, s.provenance);

  return {
    /** Every waiting message, once, for the run's next turn. `reply` is what
     *  the run had just answered; the messages follow it in the chat. */
    drain: (reply?: string): SteeringMessage[] => {
      const items = waiting.splice(0);
      if (items.length > 0 && reply?.trim()) save("assistant", reply);
      for (const item of items) {
        handedOver.push(item);
        if (saved.has(item)) continue;
        saved.add(item);
        saveMessage(item);
      }
      return items;
    },
    /** A run that starts over needs the messages it was handed again. */
    putBack: () => {
      waiting.unshift(...handedOver.splice(0));
    },
    /** Wait for the saves and give the messages on screen their ids. */
    settle: async () => {
      if (taken.length === 0) return;
      const ids = await Promise.all(taken.map((t) => t.id));
      if (!send.isShown()) return;
      ui.setMessages((prev) => {
        let next = 0;
        return prev.map((m) => {
          const t = taken[next];
          if (
            !t ||
            m.id != null ||
            m.role !== t.role ||
            m.content !== t.text ||
            m.tool_calls?.length
          )
            return m;
          const id = ids[next++];
          return id == null ? m : { ...m, id };
        });
      });
    },
    /** The run ended before it could use these: the user gets them back. */
    returnUnused: () => {
      const unused = waiting.splice(0);
      if (unused.length === 0) return;
      if (send.isShown()) {
        ui.onSteeringUnused?.(unused.map(textOf).join("\n\n"));
        return;
      }
      // Another chat is open; keep them in the chat they belong to.
      for (const s of unused) if (!saved.has(s)) saveMessage(s);
    },
  };
}
