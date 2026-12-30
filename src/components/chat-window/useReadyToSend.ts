import { useState, type RefObject } from "react";
import { useEvent } from "../../hooks/useEvent";
import type { Conversation, ServerStatus } from "../../types";

/**
 * Asked before a send, and before messages that are sent again are deleted:
 * starts the selected model when none is running, so the message box never has
 * to wait for a Start button. A failed start shows its own error in the model
 * picker.
 */
export function useReadyToSend({
  status,
  convRef,
  canSend,
  ensureModel,
  setErr,
}: {
  status: ServerStatus | null;
  convRef: RefObject<Conversation | null>;
  canSend: () => boolean;
  ensureModel?: () => Promise<boolean>;
  setErr: (message: string) => void;
}) {
  /** The model is being started for a message. */
  const [warming, setWarming] = useState(false);
  // Whether the status `send` will read already names a running model.
  const modelReady = useEvent(() => !!status?.running && !!status.model);
  const readyToSend = useEvent(async (): Promise<boolean> => {
    if (warming || !canSend()) return false;
    if (status?.running) return true;
    if (!ensureModel) {
      setErr("Start a model first");
      return false;
    }
    const askedFrom = convRef.current?.id ?? null;
    setWarming(true);
    try {
      if (!(await ensureModel())) return false;
      // The start resolves before the new status has rendered, and `send`
      // refuses until it has.
      for (let i = 0; i < 500 && !modelReady(); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      if (!modelReady()) return false;
      if ((convRef.current?.id ?? null) !== askedFrom) {
        setErr("Not sent: you switched chats while the model was loading.");
        return false;
      }
      return true;
    } catch {
      return false;
    } finally {
      setWarming(false);
    }
  });
  return { warming, readyToSend };
}
