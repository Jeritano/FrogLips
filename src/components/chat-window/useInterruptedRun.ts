import { useEffect, useRef, useState, type RefObject } from "react";
import type { ChatSend } from "../../hooks/useChatSend";
import { useEvent } from "../../hooks/useEvent";
import { logDiag } from "../../lib/diagnostics";
import { isCloudModel } from "../../lib/model-locality";
import { api, type RunCheckpoint } from "../../lib/tauri-api";
import type { Conversation, Message, ServerStatus } from "../../types";

/**
 * An agent run that was interrupted in the open chat, found by its saved
 * checkpoint. Finding one only offers to go on: the user looks at it first and
 * clicks Resume or Dismiss.
 */
export function useInterruptedRun({
  conversation,
  convRef,
  status,
  messages,
  agentOn,
  isWorking,
  resumeRun,
  setErr,
}: {
  conversation: Conversation | null;
  convRef: RefObject<Conversation | null>;
  status: ServerStatus | null;
  messages: Message[];
  /** Agent mode is on and the active model can use tools. */
  agentOn: boolean;
  isWorking: boolean;
  resumeRun: ChatSend["resumeRun"];
  setErr: (message: string) => void;
}) {
  const [found, setFound] = useState<RunCheckpoint | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  // Only a read. If it fails, nothing is offered.
  useEffect(() => {
    let ignore = false;
    if (conversation) {
      api
        .agentRunLatestCheckpoint(conversation.id)
        .then((ckpt) => {
          if (!ignore) setFound(ckpt ?? null);
        })
        .catch((e) => {
          if (!ignore) {
            setFound(null);
            logDiag({
              level: "warn",
              source: "chat-window",
              message:
                "agentRunLatestCheckpoint probe failed — resume affordance hidden",
              detail: e,
            });
          }
        });
    } else {
      setFound(null);
    }
    setReviewOpen(false);
    return () => {
      ignore = true;
    };
  }, [conversation?.id]);

  // A run that just ended may be the one on offer (the chat was left and
  // reopened while it ran): ask again.
  const recheck = useEvent(() => {
    const conv = convRef.current;
    if (!conv || !found) return;
    api
      .agentRunLatestCheckpoint(conv.id)
      .then((ckpt) => {
        if (convRef.current?.id === conv.id) setFound(ckpt ?? null);
      })
      .catch(() => setFound(null));
  });
  const wasWorkingRef = useRef(isWorking);
  useEffect(() => {
    if (wasWorkingRef.current && !isWorking) recheck();
    wasWorkingRef.current = isWorking;
  }, [isWorking, recheck]);

  // Not with a cloud route (Ollama's `:cloud` models, custom, OpenRouter): it
  // bills per turn, and a faulty resume could bill the same turns again.
  const isLocalBackend =
    (status?.backend === "ollama" || status?.backend === "mlx") &&
    !isCloudModel(status.backend, status.model);

  async function resume() {
    if (!found || busy) return;
    if (!isLocalBackend) {
      setErr(
        "Resume is available on local backends only (Ollama or MLX). " +
          "Cloud routes bill per turn, so resuming one could silently re-bill — " +
          "switch to a local model to resume this run.",
      );
      return;
    }
    if (!agentOn) {
      setErr("Turn on Agent mode to resume this run.");
      return;
    }
    setBusy(true);
    const ckpt = found;
    // The prompt that started the run, for recall only: the run goes on from
    // the checkpoint, not with a new turn.
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const prompt = lastUser?.content ?? "";
    // Withdrawn first, so a second click cannot start it twice. The run closes
    // its own checkpoints when it ends.
    setFound(null);
    setReviewOpen(false);
    try {
      await resumeRun({
        prompt,
        priorHistory: messages,
        runId: ckpt.run_id,
        turns: ckpt.turns,
      });
    } catch (e) {
      setErr(`Failed to resume run: ${e}`);
    } finally {
      setBusy(false);
    }
  }

  /** Closes the checkpoints, so the run is not offered again. If that fails it
   *  is still hidden for now. */
  async function dismiss() {
    if (!found || busy) return;
    setBusy(true);
    const conv = convRef.current;
    const ckpt = found;
    setFound(null);
    setReviewOpen(false);
    try {
      if (conv) await api.agentRunClose(ckpt.run_id, conv.id);
    } catch (e) {
      logDiag({
        level: "warn",
        source: "chat-window",
        message: "agentRunClose on dismiss failed — run may be re-offered",
        detail: e,
      });
    } finally {
      setBusy(false);
    }
  }

  return {
    /** What the banner shows, or null when there is nothing to offer. Not
     *  offered while a reply or run is going on. */
    offer:
      found && !isWorking
        ? {
            ckpt: found,
            open: reviewOpen,
            busy,
            canResume: isLocalBackend && agentOn,
            localBackend: isLocalBackend,
            onToggleReview: () => setReviewOpen((o) => !o),
            onResume: () => void resume(),
            onDismiss: () => void dismiss(),
          }
        : null,
    /** A new message replaces whatever was on offer. */
    withdraw: () => setFound(null),
  };
}
