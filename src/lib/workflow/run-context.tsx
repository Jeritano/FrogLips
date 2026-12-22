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
// Perf review M29 (2026-06-09): the workflow runner statically imports the
// whole agent-loop package; importing it here (this provider mounts eagerly
// in App) dragged ~55 KB minified into the boot chunk even for chat-only
// sessions. Load it when a run actually starts — user-initiated, so the
// one-time dynamic-import cost (~ms, cached after) is invisible.
const loadRunner = () => import("./runner");
import type {
  ContinueQuestion,
  RunWorkflowOptions,
  WorkflowHooks,
  WorkflowRunResult,
} from "./runner";
import type { WorkflowGraph } from "../../types";
import type { CardRunState } from "../../components/workflows/AgentCardNode";
import { ContinueDialog } from "../../components/workflows/ContinueDialog";
import { ToolApprovalDialog } from "../../components/ToolApprovalDialog";
import { useApprovalQueue } from "../../hooks/useApprovalQueue";
import type { AgentRunOptions } from "../agent-loop/types";
import { logDiag } from "../diagnostics";
import { announce } from "../announce";
import { assertMayStart, cardsForRun } from "./review";
import { notifyFlow, reportScheduledRefusal } from "./schedule-notify";

/** An unanswered question, or approval, counts as No after this long. */
const QUESTION_TIMEOUT_MS = 600_000;

/**
 * Per-card live state surface for the run panel.
 *
 * Mirrors the `CardRunInfo` shape `RunPanel.tsx` consumes, but lives at
 * the App-context level so it survives a `<WorkflowsPage>` unmount.
 */
export interface CardRunSnapshot {
  state: CardRunState;
  output: string;
  error?: string;
}

/**
 * Per-run summary kept after the run terminates so the user can return
 * to the Workflows view and see the final state instead of an empty
 * panel. Reset when the next run starts.
 */
export interface RunSummary {
  workflowId: number;
  status: "ok" | "failed";
  finishedAt: number;
  /** First few failing card name + error blurb, for the in-page banner
   *  that previously lived in WorkflowsPage state. Null on success. */
  errorBanner: string | null;
}

/**
 * **Stable** controls surface — id of the running workflow, the lifecycle
 * functions, and the cumulative summary. Updated only on transitions
 * (start / stop / done), so subscribers re-render at most once per run
 * boundary, not per streamed token.
 */
interface WorkflowRunControlCtx {
  runningWorkflowId: number | null;
  lastSummary: RunSummary | null;
  start(args: {
    workflowId: number;
    graph: WorkflowGraph;
    opts: Omit<
      RunWorkflowOptions,
      "signal" | "workflowId" | "askToContinue" | "askPerson"
    >;
    /** Work to do before the first card, such as loading models. Runs only
     *  after the flow has passed review and the workspace check. */
    preflight?: (signal: AbortSignal) => Promise<void>;
    /**
     * Human-readable workflow name, used only for the scheduled-run
     * completion desktop notification. Omitted falls back to a generic
     * "A scheduled flow" label.
     */
    workflowName?: string;
  }): boolean;
  stop(): void;
  /**
   * Stop a SPECIFIC running card. Today the runner executes cards through a
   * single shared abort signal (`runWorkflow` threads ONE `AbortSignal` through
   * every card's `buildCardOptions` — see runner.ts), so stopping the active
   * card stops the run as a whole (downstream cards are marked skipped) — there
   * is no per-card signal to abort one card and resume the chain. This is
   * therefore a no-op unless `cardId` is the card that is currently running,
   * which keeps the affordance honest: clicking Stop on the active card does
   * exactly what whole-run Stop does, and clicking it on any other (idle/done)
   * card does nothing.
   *
   * MID-CHAIN LIMITATION (deliberate): true "abort just card N and continue
   * with N+1" would require a per-card `AbortController` array in the runner's
   * loop plus a way to splice the chain — invasive, and the handoff contract
   * (each card consumes the previous card's output) makes "continue after a
   * stopped card" semantically murky (the next card would have no upstream
   * output). We instead ship the two honest primitives: stop-the-run-from-this-
   * card (this method) and re-run-FROM-a-card (`startCardId`, surfaced as
   * RunPanel's "Re-run from here" for done/failed cards). Re-running a single
   * card in isolation is also available from the canvas node's Run button
   * (WorkflowsPage `runSingleCard`).
   */
  stopCard(cardId: string): void;
  clearSummary(): void;
  /** Show a card's yes/no question over whatever view is open. */
  askToContinue(ask: ContinueQuestion): Promise<boolean>;
  /** Ask the person, over whatever view is open, to approve one call of a tool
   *  only a person may approve. For runs the person started. */
  askPerson: NonNullable<RunWorkflowOptions["askPerson"]>;
}

/**
 * **Hot** per-card state surface. Updates on every onCardOutput delta
 * (60+ times per second during streaming). Split from control surface
 * so consumers that only care about the runningWorkflowId chip — App
 * top bar, sidebar status — don't re-render per token (audit H7,
 * 2026-05-27).
 */
interface WorkflowRunCardCtx {
  cardStates: Record<string, CardRunSnapshot>;
}

/** Back-compat aggregate — subscribers using `useWorkflowRun()` still
 *  get the combined surface. New subscribers should prefer
 *  `useWorkflowRunControl()` or `useWorkflowRunCards()`. */
interface WorkflowRunCtx extends WorkflowRunControlCtx, WorkflowRunCardCtx {}

const ControlCtx = createContext<WorkflowRunControlCtx | null>(null);
const CardCtx = createContext<WorkflowRunCardCtx | null>(null);

/**
 * App-level provider that owns workflow run state. Mount once at the
 * App.tsx root. WorkflowsPage subscribes via `useWorkflowRun()`.
 *
 * Why a context instead of a hook called in WorkflowsPage:
 * the page unmounts on navigation (e.g. user clicks Chat). With state
 * inside the page, the unmount cleanup aborted the in-flight runner.
 * Lifting to App scope means only an App-level remount (full reload)
 * tears down the run.
 */
export function WorkflowRunProvider({ children }: { children: ReactNode }) {
  const [runningWorkflowId, setRunningWorkflowId] = useState<number | null>(
    null,
  );
  const [cardStates, setCardStates] = useState<Record<string, CardRunSnapshot>>(
    {},
  );
  const [lastSummary, setLastSummary] = useState<RunSummary | null>(null);
  // Synchronous mirror — needed because `start` may be called twice in
  // the same event-loop tick (e.g. click + workflow-trigger event) and
  // the React state update wouldn't have applied yet.
  const runningIdRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // The card currently executing, tracked synchronously so `stopCard` can
  // verify a stop request targets the active card without subscribing to the
  // hot per-card snapshot. Set on onCardStart, cleared on the run boundary.
  const runningCardIdRef = useRef<string | null>(null);
  // Provenance of the in-flight run, captured at `start` so the completion
  // notification (scheduled runs only) knows whether to fire and what to name.
  const runProvenanceRef = useRef<{ scheduled: boolean; name: string } | null>(
    null,
  );

  const updateCard = useCallback(
    (id: string, patch: Partial<CardRunSnapshot>) => {
      setCardStates((s) => {
        const prev = s[id] ?? { state: "idle" as CardRunState, output: "" };
        return { ...s, [id]: { ...prev, ...patch } };
      });
    },
    [],
  );

  const clearSummary = useCallback(() => setLastSummary(null), []);

  // Unmounting (Retry after a crash remounts the app without a reload) stops
  // the run, so no flow keeps going where no Stop button reaches it.
  useEffect(() => () => abortRef.current?.abort(), []);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    // Don't null abortRef.current synchronously — a second Stop click
    // is then a safe no-op, and the runner's onWorkflowDone path
    // resets everything when it actually wraps up.
  }, []);

  // Stop a specific card. Only honored when `cardId` is the card actually
  // running — see the interface doc for why this can't resume the chain. A
  // stop request for any other card is a deliberate no-op.
  const stopCard = useCallback((cardId: string) => {
    if (runningCardIdRef.current === cardId) {
      abortRef.current?.abort();
    }
  }, []);

  const [question, setQuestion] = useState<
    (ContinueQuestion & { answer: (yes: boolean) => void }) | null
  >(null);

  const askToContinue = useCallback(
    (ask: ContinueQuestion) =>
      new Promise<boolean>((resolve) => {
        const answer = (yes: boolean) => {
          clearTimeout(timer);
          ask.signal.removeEventListener("abort", onAbort);
          setQuestion((q) => (q?.answer === answer ? null : q));
          resolve(yes);
        };
        const onAbort = () => answer(false);
        const timer = setTimeout(() => answer(false), QUESTION_TIMEOUT_MS);
        ask.signal.addEventListener("abort", onAbort, { once: true });
        setQuestion({ ...ask, answer });
        if (ask.signal.aborted) return answer(false);
        const prov = runProvenanceRef.current;
        if (prov?.scheduled) {
          notifyFlow("A scheduled flow needs your answer", prov.name);
        }
      }),
    [],
  );

  // Approvals for tools only a person may approve, from runs the person
  // started. One at a time; unanswered for QUESTION_TIMEOUT_MS counts as No.
  const approvals = useApprovalQueue();
  const requestApproval = approvals.request;
  const askPerson = useCallback<AgentRunOptions["requestConfirmation"]>(
    async (toolName, args, risk, context) => {
      const outer = context?.signal;
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      let unanswered = false;
      const timer = setTimeout(() => {
        unanswered = true;
        ac.abort();
      }, QUESTION_TIMEOUT_MS);
      if (outer?.aborted) ac.abort();
      else outer?.addEventListener("abort", onAbort, { once: true });
      try {
        const decision = await requestApproval(toolName, args, risk, {
          ...context,
          offersRunChoices: false,
          signal: ac.signal,
        });
        return unanswered && !outer?.aborted
          ? { approve: false, reason: "needs_person" }
          : decision;
      } finally {
        clearTimeout(timer);
        outer?.removeEventListener("abort", onAbort);
      }
    },
    [requestApproval],
  );

  const start = useCallback<WorkflowRunCtx["start"]>(
    ({ workflowId, graph, opts, preflight, workflowName }) => {
      if (runningIdRef.current !== null) {
        return false;
      }
      runningIdRef.current = workflowId;
      runningCardIdRef.current = null;
      // Capture provenance for the completion notification. Only scheduled
      // runs notify (a manual run already has the user's attention on-screen).
      runProvenanceRef.current = {
        scheduled: opts.scheduled === true,
        name: workflowName?.trim() || "A scheduled flow",
      };
      setRunningWorkflowId(workflowId);
      setCardStates({});
      setLastSummary(null);

      const ac = new AbortController();
      abortRef.current = ac;
      announce("Workflow run started");

      // Hoisted above the try so the finally can always clear a pending
      // coalesce flush — even when runWorkflow THROWS before onWorkflowDone
      // fires (e.g. the needsReview gate rejects before any card runs). A
      // leaked setTimeout would otherwise hold a stale flush + the deltaBuf
      // alive past the failed run. The flush callback assigned inside the try
      // resets this to null on its own.
      let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
      const clearCoalesce = () => {
        if (coalesceTimer != null) {
          clearTimeout(coalesceTimer);
          coalesceTimer = null;
        }
      };

      void (async () => {
        try {
          await assertMayStart(cardsForRun(graph, opts), {
            scheduled: opts.scheduled === true,
          });
          if (!ac.signal.aborted) await preflight?.(ac.signal);
          if (ac.signal.aborted) return;

          // Audit M-A2 (2026-05-27): per-card delta coalescing mirrors the
          // chat-path fix (H5/H6). Previous impl did `prev.output + text`
          // inside setCardStates on every delta — O(n²) over a card
          // streaming 60+ deltas/sec for 30 s. Buffer deltas per card in
          // a Map<string, string[]>, flush every 16ms (one frame) into
          // a single setCardStates that produces one React reconcile per
          // tick instead of one per delta.
          const deltaBuf = new Map<string, string[]>();
          // Display tail kept per card in the run panel (full output is
          // unaffected — it flows to downstream cards and the run record).
          const OUTPUT_TAIL_MAX = 32_768;
          const flushDeltas = () => {
            coalesceTimer = null;
            if (deltaBuf.size === 0) return;
            const batch = new Map(deltaBuf);
            deltaBuf.clear();
            setCardStates((s) => {
              const next = { ...s };
              for (const [id, parts] of batch) {
                const joined = parts.join("");
                const prev = next[id] ?? {
                  state: "running" as CardRunState,
                  output: "",
                };
                // Perf review C5 (2026-06-09): cap the DISPLAY buffer to a
                // tail. The run panel renders this as one <pre>; past
                // ~30-60 KB each 16ms flush re-laid-out thousands of wrapped
                // lines (multi-ms frames) and the buffer was retained
                // unbounded after the run. Status panel is read-only — the
                // full output still reaches the next card and the run
                // record. Slice on a char boundary (slice can split a
                // surrogate pair only if the cut lands mid-pair; guard it).
                let merged = prev.output + joined;
                if (merged.length > OUTPUT_TAIL_MAX) {
                  let cut = merged.length - OUTPUT_TAIL_MAX;
                  const c = merged.charCodeAt(cut);
                  if (c >= 0xdc00 && c <= 0xdfff) cut++;
                  merged = merged.slice(cut);
                }
                next[id] = { ...prev, output: merged };
              }
              return next;
            });
          };
          const scheduleFlush = () => {
            if (coalesceTimer != null) return;
            coalesceTimer = setTimeout(flushDeltas, 16);
          };
          const hooks: WorkflowHooks = {
            onCardStart: (id) => {
              // Track the active card synchronously so `stopCard(id)` can
              // verify a stop targets the running card.
              runningCardIdRef.current = id;
              updateCard(id, { state: "running" });
            },
            onCardOutput: (id, text) => {
              const cur = deltaBuf.get(id) ?? [];
              cur.push(text);
              deltaBuf.set(id, cur);
              scheduleFlush();
            },
            onCardDone: (id, result) => {
              // Flush any pending deltas so the card's final output
              // reflects the full streamed text before we transition to
              // a terminal state. Synchronous (clears the coalesce
              // timer) so the next React reconcile sees the complete
              // string, not a half-flushed buffer.
              clearCoalesce();
              flushDeltas();
              if (result.status === "ok") updateCard(id, { state: "done" });
              else if (result.status === "skipped")
                updateCard(id, { state: "idle" });
              else if (
                result.status === "aborted" ||
                result.status === "error"
              ) {
                updateCard(id, { state: "failed" });
              }
            },
            onCardError: (id, message) => {
              updateCard(id, { state: "failed", error: message });
            },
            onWorkflowDone: (results: WorkflowRunResult) => {
              // Compose user-visible banner same shape as the prior
              // in-WorkflowsPage logic so the UX is unchanged.
              let errorBanner: string | null = null;
              if (results.status === "failed") {
                const failed = results.cards.filter(
                  (c) => c.status === "error",
                );
                if (failed.length > 0) {
                  const sample = failed.slice(0, 3).map((c) => {
                    const errMsg = (c.error ?? "unknown error").slice(0, 200);
                    return `${c.name}: ${errMsg}`;
                  });
                  const more =
                    failed.length > 3 ? ` (+${failed.length - 3} more)` : "";
                  errorBanner = `Workflow failed — ${failed.length} card(s) errored:\n${sample.join("\n")}${more}`;
                }
              }
              setLastSummary({
                workflowId,
                status: results.status,
                finishedAt: Date.now(),
                errorBanner,
              });
              // Scheduled runs may finish while the user is in another app or
              // on a different view, so surface a desktop notification (manual
              // runs already have the user's attention on-screen). Reuse the
              // app's native notification mechanism (`agent_show_notification`,
              // approval-minted by the api wrapper). Best-effort — a failure to
              // notify must never affect run bookkeeping.
              const prov = runProvenanceRef.current;
              if (prov?.scheduled) {
                const ok = results.status === "ok";
                if (results.halted) {
                  notifyFlow(
                    "Scheduled flow stopped",
                    `${prov.name} stopped at ${results.halted.cardName}: ${results.halted.key} — ${results.halted.value}`,
                  );
                } else {
                  notifyFlow(
                    ok ? "Scheduled flow finished" : "Scheduled flow failed",
                    `${prov.name} ${ok ? "completed successfully." : "failed — open Flows for details."}`,
                  );
                }
              }
              runProvenanceRef.current = null;
              runningCardIdRef.current = null;
              runningIdRef.current = null;
              abortRef.current = null;
              setRunningWorkflowId(null);
              announce(
                results.status === "ok"
                  ? "Workflow run finished"
                  : "Workflow run failed",
              );
            },
          };

          const { runWorkflow } = await loadRunner();
          await runWorkflow(graph, hooks, {
            ...opts,
            workflowId,
            signal: ac.signal,
            askToContinue,
            // Nobody is asked about a scheduled run's calls: there, tools only
            // a person may approve are not offered and are refused.
            ...(opts.scheduled === true ? {} : { askPerson }),
          });
        } catch (e) {
          // Stopped while it was being prepared; nothing ran.
          if (ac.signal.aborted) return;
          const why = e instanceof Error ? e.message : String(e);
          logDiag({
            level: "error",
            source: "workflow-run",
            message: "runWorkflow threw outside hook path",
            detail: e,
          });
          // A thrown run never fires onWorkflowDone, so any card already
          // flipped to "running" would otherwise be stranded mid-run in the
          // panel. Reset every non-terminal card to "failed" so the error is
          // visible instead of a zombie spinner. Cards that already reached a
          // terminal state (done/failed/idle) are left as-is.
          setCardStates((s) => {
            let mutated = false;
            const next: Record<string, CardRunSnapshot> = {};
            for (const [id, snap] of Object.entries(s)) {
              if (snap.state === "running") {
                next[id] = { ...snap, state: "failed" };
                mutated = true;
              } else {
                next[id] = snap;
              }
            }
            return mutated ? next : s;
          });
          setLastSummary({
            workflowId,
            status: "failed",
            finishedAt: Date.now(),
            errorBanner: `Workflow run failed: ${why}`,
          });
          const prov = runProvenanceRef.current;
          if (prov?.scheduled) {
            reportScheduledRefusal(workflowId, prov.name, why);
          }
        } finally {
          // Always release a pending coalesce flush — on the success path the
          // onCardDone handler already cleared it, but a throw before/without
          // that handler (e.g. the needsReview gate, or a preflight reject)
          // would otherwise leak the timer + retain the delta buffer.
          clearCoalesce();
          // Release the run on every exit path onWorkflowDone did not reach: a
          // refused or thrown run, or a Stop before the first card. Another run
          // may have started since, so only clear what is still ours.
          if (abortRef.current === ac) {
            runProvenanceRef.current = null;
            runningCardIdRef.current = null;
            runningIdRef.current = null;
            abortRef.current = null;
            setRunningWorkflowId(null);
          }
        }
      })();

      return true;
    },
    [updateCard, askToContinue, askPerson],
  );

  // Stable controls — memoized on transitions only, not on cardStates.
  // A subscriber to ControlCtx (e.g. App's top-bar workflows button)
  // re-renders only when the running id flips or the run summary lands,
  // NOT on every streamed token (audit H7).
  const controlValue = useMemo<WorkflowRunControlCtx>(
    () => ({
      runningWorkflowId,
      lastSummary,
      start,
      stop,
      stopCard,
      clearSummary,
      askToContinue,
      askPerson,
    }),
    [
      runningWorkflowId,
      lastSummary,
      start,
      stop,
      stopCard,
      clearSummary,
      askToContinue,
      askPerson,
    ],
  );
  // Hot per-card state — updates on every delta. Subscribers should be
  // scoped to the panel that actually renders the per-card chrome.
  const cardValue = useMemo<WorkflowRunCardCtx>(
    () => ({ cardStates }),
    [cardStates],
  );

  return (
    <ControlCtx.Provider value={controlValue}>
      <CardCtx.Provider value={cardValue}>
        {children}
        {question && (
          <ContinueDialog
            cardName={question.cardName}
            question={question.question}
            report={question.report}
            onAnswer={question.answer}
          />
        )}
        {approvals.current && (
          <ToolApprovalDialog
            key={approvals.current.id}
            request={approvals.current}
            waiting={approvals.waiting}
            workspaceRoot={null}
            onDecide={(d) =>
              approvals.current && approvals.settle(approvals.current.id, d)
            }
          />
        )}
      </CardCtx.Provider>
    </ControlCtx.Provider>
  );
}

/**
 * Subscribe to the stable controls only (running id + summary +
 * start/stop/clearSummary). Does NOT re-render on per-card streaming.
 * Use this in chrome that lives outside the workflows page (App top
 * bar, sidebar status chip).
 */
export function useWorkflowRunControl(): WorkflowRunControlCtx {
  const ctx = useContext(ControlCtx);
  if (!ctx) {
    throw new Error(
      "useWorkflowRunControl() must be used inside <WorkflowRunProvider>. " +
        "Mount the provider at the App.tsx root, above every page that " +
        "needs to observe or control workflow runs.",
    );
  }
  return ctx;
}

/**
 * Subscribe to per-card live state. Re-renders on every streamed token.
 * Use only inside the workflows page card panel.
 */
export function useWorkflowRunCards(): WorkflowRunCardCtx {
  const ctx = useContext(CardCtx);
  if (!ctx) {
    throw new Error(
      "useWorkflowRunCards() must be used inside <WorkflowRunProvider>.",
    );
  }
  return ctx;
}

/**
 * Back-compat aggregate. Existing call sites keep working; they pay the
 * old re-render cost (subscribed to both contexts). Migrate to the
 * narrower hooks above to drop the streaming-token re-render cost.
 *
 * Throws if used outside `<WorkflowRunProvider>`. That's deliberate —
 * a silent fallback would let a consumer silently lose run continuity
 * when the provider is accidentally removed during a refactor.
 */
export function useWorkflowRun(): WorkflowRunCtx {
  const control = useWorkflowRunControl();
  const cards = useWorkflowRunCards();
  return { ...control, ...cards };
}
