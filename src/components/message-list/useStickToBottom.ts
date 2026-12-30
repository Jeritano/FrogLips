import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { AgentStatus } from "../../lib/agent-loop";

/** During a reply the list scrolls on every third frame only: it grows by a few
 *  pixels in between, and scrolling is the costly part. */
const SCROLL_THROTTLE_FRAMES = 3;

/** This close to the bottom counts as being there. */
const STICK_THRESHOLD_PX = 64;

/**
 * Keeps the newest text in view while the user is at the bottom of the list.
 * Scrolling up to read stops that, going back to the bottom starts it again.
 */
export function useStickToBottom({
  listRef,
  visible,
  conversationId,
  messageCount,
  streaming,
  agentStatus,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  visible: boolean;
  conversationId: number | null | undefined;
  messageCount: number;
  streaming: string | undefined;
  agentStatus: AgentStatus | undefined;
}) {
  const stickRef = useRef(true);
  const scrollRafRef = useRef<number | null>(null);
  const scrollTickRef = useRef(0);
  const [showJump, setShowJump] = useState(false);
  /** Text is coming in, or an agent is about to add some. */
  const isActive =
    streaming !== undefined ||
    agentStatus === "thinking" ||
    agentStatus === "tool";
  // The latest value, for the scroll handler, which is made once.
  const activeRef = useRef(false);
  activeRef.current = isActive;

  // Once per frame: a flick of the finger sends dozens of scroll events.
  const stickRafRef = useRef<number | null>(null);
  const recomputeStick = useCallback(() => {
    if (stickRafRef.current != null) return;
    stickRafRef.current = requestAnimationFrame(() => {
      stickRafRef.current = null;
      const el = listRef.current;
      if (!el) return;
      const stuck =
        el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
      stickRef.current = stuck;
      setShowJump(!stuck && activeRef.current);
    });
  }, []);
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    el.addEventListener("scroll", recomputeStick, { passive: true });
    return () => {
      el.removeEventListener("scroll", recomputeStick);
      if (stickRafRef.current != null) {
        cancelAnimationFrame(stickRafRef.current);
        stickRafRef.current = null;
      }
    };
  }, [recomputeStick]);

  // Another chat starts at its newest message.
  useEffect(() => {
    stickRef.current = true;
  }, [conversationId]);

  // A hidden list has no height, so it did not follow meanwhile. On return, go
  // to the newest text unless the user had scrolled away from it.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (visible && el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [visible]);

  useEffect(() => {
    if (!stickRef.current) return;
    if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
    const isStreamingTick = streaming !== undefined;
    if (isStreamingTick) {
      scrollTickRef.current =
        (scrollTickRef.current + 1) % SCROLL_THROTTLE_FRAMES;
      if (scrollTickRef.current !== 0) return;
    }
    const behavior: ScrollBehavior =
      isStreamingTick || agentStatus === "thinking" || agentStatus === "tool"
        ? "auto"
        : "smooth";
    scrollRafRef.current = requestAnimationFrame(() => {
      const el = listRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior });
    });
    return () => {
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
    };
  }, [messageCount, streaming, agentStatus]);

  // Text that comes in below a scrolled-up view sends no scroll event, so the
  // way back is offered from here too.
  useEffect(() => {
    if (!isActive) {
      setShowJump(false);
      return;
    }
    setShowJump(!stickRef.current);
  }, [isActive, streaming, messageCount]);

  const jumpToLatest = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    stickRef.current = true;
    setShowJump(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, []);

  /** Leaves the view where it is until the user goes back to the bottom. */
  const stopFollowing = useCallback(() => {
    stickRef.current = false;
  }, []);

  return { showJump, jumpToLatest, stopFollowing };
}
