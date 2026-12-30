import { useEffect, useReducer, type ComponentType } from "react";
import { logDiag } from "./diagnostics";

/**
 * A part of a page that shows only after a click, kept out of the page's own
 * chunk. Call `preload` once the page is up: from then on the part is drawn in
 * the same step as the click, like one that was never split off. `React.lazy`
 * draws its fallback first even then, and React holds the part back for up to
 * 300 ms after it.
 */
export function lazyPart<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> & { preload: () => Promise<void> } {
  let loaded: ComponentType<P> | null = null;

  /** A failed load is logged; the next preload or click tries again. */
  const preload = async () => {
    try {
      loaded ??= await load();
    } catch (err) {
      logDiag({
        level: "warn",
        source: "lazy-part",
        message: "a part of the page could not be loaded",
        detail: err,
      });
    }
  };

  function LazyPart(props: P) {
    const [, redraw] = useReducer((n: number) => n + 1, 0);
    const Part = loaded;
    // Clicked before the preload was done: drawn as soon as it is there.
    useEffect(() => {
      if (Part) return;
      let live = true;
      void preload().then(() => {
        if (live) redraw();
      });
      return () => {
        live = false;
      };
    }, []);
    return Part ? <Part {...props} /> : null;
  }

  return Object.assign(LazyPart, { preload });
}
