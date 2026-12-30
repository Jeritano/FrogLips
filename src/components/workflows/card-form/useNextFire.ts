import { useEffect, useMemo, useState } from "react";
import { nextFireFor } from "./schedule";

/** The longest wait `setTimeout` can take (about 24 days). */
const LONGEST_WAIT_MS = 2 ** 31 - 1;

/**
 * When a schedule fires next, or null when it does not (see `nextFireFor`).
 * It is worked out again once that time has passed: a timer waits for it, and
 * coming back to the window looks as well, because timers stand still while the
 * Mac sleeps.
 */
export function useNextFire(schedule: string | null): Date | null {
  // Counts the shown times that have passed.
  const [passed, setPassed] = useState(0);
  const next = useMemo(() => nextFireFor(schedule), [schedule, passed]);

  useEffect(() => {
    if (!next) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      clearTimeout(timer);
      const left = next.getTime() - Date.now();
      if (left > 0) timer = setTimeout(check, Math.min(left, LONGEST_WAIT_MS));
      else setPassed((n) => n + 1);
    };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [next]);

  return next;
}
