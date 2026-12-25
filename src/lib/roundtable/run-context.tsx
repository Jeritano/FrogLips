import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { runRoundtable, type RoundtableHooks } from "./engine";
import type { PriceTable } from "./cost";
import type {
  RoundtableConfig,
  RoundtableEndReason,
  RoundtableTotals,
  Turn,
} from "./types";
import { announce } from "../announce";
import { logDiag } from "../diagnostics";

/**
 * App-level provider that owns a running roundtable so it survives navigating
 * away from the Roundtable view (like the video + workflow providers). Only a
 * full app reload tears down the loop; the transcript built so far stays in
 * state. One run at a time.
 *
 * Delta coalescing (16ms) mirrors the workflow runner: a streaming turn emits
 * many deltas/sec; buffer them and flush once per frame into one setState.
 */

const EMPTY_TOTALS: RoundtableTotals = {
  turns: 0,
  tokensIn: 0,
  tokensOut: 0,
  usd: 0,
  usdPartial: false,
};

/** A finished run, as handed to `start`'s `onFinished`. */
export interface FinishedRoundtable {
  config: RoundtableConfig;
  turns: Turn[];
  totals: RoundtableTotals;
  endReason: RoundtableEndReason | null;
  completedAt: number;
}

interface RoundtableRunCtx {
  running: boolean;
  /** Config of the active/last run (for the live view to render seats). */
  config: RoundtableConfig | null;
  turns: Turn[];
  totals: RoundtableTotals;
  statusLabel: string;
  endReason: RoundtableEndReason | null;
  completedAt: number;
  /**
   * `onFinished` is called once when the run ends, from this provider, so a
   * result is saved at that moment even if the Table page is not on screen.
   */
  start(
    config: RoundtableConfig,
    prices: PriceTable,
    onFinished?: (run: FinishedRoundtable) => void,
  ): boolean;
  inject(text: string): void;
  stop(): void;
  clear(): void;
}

const Ctx = createContext<RoundtableRunCtx | null>(null);

export function RoundtableRunProvider({ children }: { children: ReactNode }) {
  const [running, setRunning] = useState(false);
  const [config, setConfig] = useState<RoundtableConfig | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [totals, setTotals] = useState<RoundtableTotals>(EMPTY_TOTALS);
  const [statusLabel, setStatusLabel] = useState("");
  const [endReason, setEndReason] = useState<RoundtableEndReason | null>(null);
  const [completedAt, setCompletedAt] = useState(0);
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const injectCounter = useRef(0);
  // Buffer of moderator turns awaiting fold-in to the engine's transcript.
  // The engine drains this once per round (RT-1) so a mid-run steer reaches
  // the next seat — not just the display.
  const injectionBuf = useRef<Turn[]>([]);
  // Live delta-coalescing flush timer, tracked so unmount can clear it.
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Unmount safety net (HMR / full teardown mid-run): abort the in-flight run
  // so it stops streaming + spending, and clear any pending flush timer so it
  // can't setState on an unmounted tree. The provider sits App-high and rarely
  // unmounts, but when it does this prevents a leaked run + controller.
  useEffect(
    () => () => {
      abortRef.current?.abort();
      if (flushTimerRef.current != null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
    },
    [],
  );

  const onFinishedRef = useRef<((run: FinishedRoundtable) => void) | null>(
    null,
  );
  useEffect(() => {
    const done = onFinishedRef.current;
    if (!completedAt || running || !config || !done) return;
    onFinishedRef.current = null;
    if (turns.length > 0)
      done({ config, turns, totals, endReason, completedAt });
  }, [completedAt, running, config, turns, totals, endReason]);

  const start = useCallback<RoundtableRunCtx["start"]>((cfg, prices, onFinished) => {
    if (runningRef.current) return false;
    runningRef.current = true;
    onFinishedRef.current = onFinished ?? null;
    setCompletedAt(0);
    // Reset the inject buffer so a moderator turn stranded at the tail of a
    // PRIOR run (injected after its last round drained) can't bleed into this
    // run's round-0 transcript.
    injectionBuf.current = [];
    setRunning(true);
    setConfig(cfg);
    setTurns([]);
    setTotals(EMPTY_TOTALS);
    setEndReason(null);
    setStatusLabel("starting");

    const ac = new AbortController();
    abortRef.current = ac;
    announce("Roundtable started");

    // Per-turn delta coalescing.
    const buf = new Map<string, string[]>();
    const flush = () => {
      flushTimerRef.current = null;
      if (buf.size === 0) return;
      const batch = new Map(buf);
      buf.clear();
      setTurns((ts) =>
        ts.map((t) => {
          const parts = batch.get(t.id);
          return parts ? { ...t, text: t.text + parts.join("") } : t;
        }),
      );
    };
    const schedule = () => {
      if (flushTimerRef.current != null) return;
      flushTimerRef.current = setTimeout(flush, 16);
    };

    const hooks: RoundtableHooks = {
      onRound: (r) => setStatusLabel(`Round ${r + 1}/${cfg.stop.maxRounds}`),
      onTurnStart: (turn) => setTurns((ts) => [...ts, { ...turn }]),
      onTurnDelta: (id, d) => {
        const cur = buf.get(id) ?? [];
        cur.push(d);
        buf.set(id, cur);
        schedule();
      },
      onTurnDone: (turn) => {
        if (flushTimerRef.current != null) {
          clearTimeout(flushTimerRef.current);
          flushTimerRef.current = null;
        }
        flush();
        setTurns((ts) => ts.map((t) => (t.id === turn.id ? { ...turn } : t)));
      },
      onTotals: (tot) => setTotals(tot),
    };

    void (async () => {
      try {
        const res = await runRoundtable(cfg, hooks, {
          signal: ac.signal,
          prices,
          drainInjections: () => injectionBuf.current.splice(0),
        });
        setEndReason(res.reason);
        setTotals(res.totals);
      } catch (e) {
        logDiag({
          level: "error",
          source: "roundtable",
          message: "runRoundtable threw",
          detail: e,
        });
        setEndReason("error");
      } finally {
        runningRef.current = false;
        abortRef.current = null;
        setRunning(false);
        setStatusLabel("");
        setCompletedAt(Date.now());
        announce("Roundtable ended");
      }
    })();

    return true;
  }, []);

  const stop = useCallback(() => abortRef.current?.abort(), []);

  // Moderator injection — append a user steering message to the live transcript
  // (doesn't count toward the round cap; the next seat sees it as context).
  const inject = useCallback((text: string) => {
    // Only meaningful mid-run: guards a post-run inject() from leaking a stale
    // moderator turn into the NEXT run's round-0 drain (injectionBuf is drained
    // by the engine, not reset by start()).
    if (!runningRef.current) return;
    const body = text.trim();
    if (!body) return;
    const mod: Turn = {
      id: `mod${injectCounter.current++}`,
      seatId: "__moderator__",
      speaker: "Moderator",
      color: "#a1a1aa",
      text: body,
      status: "done",
      round: -1,
      kind: "moderator",
      tokensIn: 0,
      tokensOut: 0,
      usd: 0,
    };
    // Display it immediately AND queue it for the engine to fold into the
    // transcript before the next seat speaks (RT-1).
    injectionBuf.current.push(mod);
    setTurns((ts) => [...ts, mod]);
  }, []);

  const clear = useCallback(() => {
    if (runningRef.current) return;
    setTurns([]);
    setConfig(null);
    setEndReason(null);
    setTotals(EMPTY_TOTALS);
    setStatusLabel("");
  }, []);

  const value = useMemo<RoundtableRunCtx>(
    () => ({
      running,
      config,
      turns,
      totals,
      statusLabel,
      endReason,
      completedAt,
      start,
      inject,
      stop,
      clear,
    }),
    [
      running,
      config,
      turns,
      totals,
      statusLabel,
      endReason,
      completedAt,
      start,
      inject,
      stop,
      clear,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useRoundtableRun(): RoundtableRunCtx {
  const ctx = useContext(Ctx);
  if (!ctx) {
    throw new Error(
      "useRoundtableRun() must be used inside <RoundtableRunProvider>.",
    );
  }
  return ctx;
}
