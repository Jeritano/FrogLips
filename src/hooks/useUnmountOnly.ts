import { useEffect, useRef, type RefObject } from "react";

/**
 * Run `fn` when the component is really removed, not when its page is hidden.
 *
 * App keeps opened pages in `<Activity>`, which also runs effect cleanups when
 * a page is hidden. Work that must survive that (a card test, say) is stopped
 * here instead: a hidden page keeps its nodes in the document, a removed
 * component does not.
 */
export function useUnmountOnly(
  nodeRef: RefObject<HTMLElement | null>,
  fn: () => void,
): void {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    const node = nodeRef.current;
    return () => {
      if (!node?.isConnected) fnRef.current();
    };
  }, [nodeRef]);
}
