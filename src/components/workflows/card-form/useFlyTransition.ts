import { useEffect, useRef, useState } from "react";

/** Origin rect the card flies in from / back to (the deck or a placed node). */
export interface FormOrigin {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The card flies in from `origin` on open. `exit` animates it out, then runs
 * its callback once the transition ends. The `--wf-fly-*` custom properties
 * drive the fly transform; all motion is gated by the global
 * prefers-reduced-motion rule.
 */
export function useFlyTransition(origin: FormOrigin | null) {
  const cardRef = useRef<HTMLDivElement>(null);
  // `entered` flips on after first paint so the CSS transition runs from the
  // origin transform to the resting (centered) state.
  const [entered, setEntered] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [fadeOut, setFadeOut] = useState(false);
  // A second click while the card animates out must not save it twice.
  const leavingRef = useRef(false);

  useEffect(() => {
    const id = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(id);
  }, []);

  // `mode` "fly" returns it to the origin rect; "fade" dissolves it in place.
  // Falls through immediately under reduced motion (the transition is zeroed
  // there, so `transitionend` may not fire).
  function exit(then: () => void, mode: "fly" | "fade" = "fly") {
    const node = cardRef.current;
    const reduce = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (!node || reduce) {
      then();
      return;
    }
    if (leavingRef.current) return;
    leavingRef.current = true;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      then();
    };
    node.addEventListener("transitionend", finish, { once: true });
    setTimeout(finish, 400);
    if (mode === "fade") setFadeOut(true);
    else setLeaving(true);
  }

  // Translate from card-center to origin-center; scale down to origin size.
  const flyStyle: React.CSSProperties = origin
    ? {
        ["--wf-fly-x" as string]: `${origin.x + origin.w / 2}px`,
        ["--wf-fly-y" as string]: `${origin.y + origin.h / 2}px`,
        ["--wf-fly-scale" as string]: String(Math.max(origin.w / 420, 0.12)),
      }
    : {};

  const stateClass = fadeOut
    ? "is-leaving-fade"
    : leaving
      ? "is-leaving"
      : entered
        ? "is-entered"
        : "is-entering";

  return { cardRef, flyStyle, stateClass, exit };
}
