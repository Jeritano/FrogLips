import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { MessageList } from "../MessageList";

type SetStreaming = (text: string | undefined) => void;

/**
 * The reply being written, held apart from the window. Its text changes about
 * 60 times a second, so it lives in {@link StreamingMessageList}, which hands
 * its setter up through `registerStreamSetter`; the window itself only knows
 * whether there is one, and redraws when a reply starts and ends.
 */
export function useStreamingText() {
  const setTextRef = useRef<SetStreaming | null>(null);
  const registerStreamSetter = useCallback((fn: SetStreaming | null) => {
    setTextRef.current = fn;
  }, []);
  const [isStreaming, setIsStreaming] = useState(false);
  const setStreaming = useCallback<SetStreaming>((text) => {
    setTextRef.current?.(text);
    // The same value again does not redraw the window.
    setIsStreaming(text !== undefined);
  }, []);
  return { isStreaming, setStreaming, registerStreamSetter };
}

type Props = Omit<ComponentProps<typeof MessageList>, "streaming"> & {
  registerStreamSetter: (fn: SetStreaming | null) => void;
};

/**
 * The message list with the reply being written. Memoized, with props that all
 * stay the same during a reply: only the reply's own bubble is drawn again.
 */
export const StreamingMessageList = memo(function StreamingMessageList({
  registerStreamSetter,
  ...listProps
}: Props) {
  const [streaming, setStreaming] = useState<string | undefined>();
  useEffect(() => {
    registerStreamSetter(setStreaming);
    return () => registerStreamSetter(null);
  }, [registerStreamSetter]);
  return <MessageList {...listProps} streaming={streaming} />;
});
