/** What the App tests draw in place of the pages, and what it recorded. */
import { useEffect, useRef, type ComponentType } from "react";
import type { vi } from "vitest";

export type Handler = (e: { payload: unknown }) => void;

export const h = {
  /** Commands the app may call; anything not listed answers undefined. */
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
  listeners: new Map<string, Set<Handler>>(),
  /** Per stand-in: draws, mounts, and how many are switched on now. */
  draws: {} as Record<string, number>,
  mounts: {} as Record<string, number>,
  live: {} as Record<string, number>,
  /** Last props each stand-in was given. */
  props: {} as Record<string, Record<string, unknown>>,
  /** Extra content for a stand-in, for a test that needs its own. */
  extra: {} as Record<string, ComponentType | undefined>,
  /** Draw the real chat instead of its stand-in. */
  realChat: false,
};

/** A component that takes the place of `name` and keeps count of itself. */
export function standIn(name: string) {
  return function StandIn(props: Record<string, unknown>) {
    h.draws[name] = (h.draws[name] ?? 0) + 1;
    h.props[name] = props;
    const first = useRef(true);
    useEffect(() => {
      if (first.current) h.mounts[name] = (h.mounts[name] ?? 0) + 1;
      first.current = false;
      h.live[name] = (h.live[name] ?? 0) + 1;
      return () => {
        h.live[name] -= 1;
      };
    }, []);
    const Extra = h.extra[name];
    return (
      <div data-testid={`page-${name}`}>
        <input data-testid={`draft-${name}`} />
        {Extra && <Extra />}
      </div>
    );
  };
}
