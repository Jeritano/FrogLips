import { useCallback, useRef, useState } from "react";
import { useUnmountOnly } from "../../../hooks/useUnmountOnly";
import type { WorkflowCard } from "../../../types";
import { VisibleText } from "../../VisibleText";

/**
 * Runs a card once with your current edits and does not record the run.
 * Resolves with the final text, throws on failure; `signal` cancels it.
 */
export type TestCard = (
  card: WorkflowCard,
  sampleInput: string,
  onDelta: (text: string) => void,
  signal: AbortSignal,
) => Promise<string>;

/**
 * A collapsible section that runs the CURRENT draft in isolation against a
 * user-typed sample input, streaming the output inline. Uses the parent's
 * `onTest` (wired to the workflow runner) so the card runs exactly as it would
 * in a real chain — same model/backend/tools/approval policy — but without the
 * rest of the graph and without recording a run in history. The sample input
 * is fed in as the upstream handoff so cards that consume "previous step
 * output" can be exercised without wiring a real predecessor.
 */
export function TestCardSection({
  draft,
  onTest,
}: {
  draft: WorkflowCard;
  onTest: TestCard;
}) {
  const [sample, setSample] = useState("");
  const [output, setOutput] = useState("");
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  // Closing the form (Save/Cancel) stops a test in progress; going to another
  // page does not.
  const rootRef = useRef<HTMLDetailsElement>(null);
  useUnmountOnly(rootRef, () => abortRef.current?.abort());

  const stop = useCallback(() => abortRef.current?.abort(), []);

  const run = useCallback(async () => {
    setErr(null);
    setOutput("");
    setDone(false);
    setRunning(true);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      // Stream deltas straight into the output buffer. The runner already caps
      // a card's output; this view just appends what it streams.
      const final = await onTest(
        draft,
        sample,
        (text) => setOutput((prev) => prev + text),
        ac.signal,
      );
      if (!ac.signal.aborted) {
        // Prefer the final text (post-cap) when present; otherwise keep the
        // streamed buffer (some backends don't stream a separate final).
        if (final) setOutput(final);
        setDone(true);
      }
    } catch (e) {
      if (!ac.signal.aborted) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setRunning(false);
    }
  }, [draft, onTest, sample]);

  return (
    <details
      ref={rootRef}
      className="wf-field wf-collapse"
      data-testid="wf-test-card"
    >
      <summary className="wf-collapse-summary">
        <span>Test this card</span>
      </summary>
      <div className="wf-collapse-body" style={{ display: "grid", gap: 8 }}>
        <label className="wf-field" style={{ margin: 0 }}>
          <span>Sample input (optional)</span>
          <textarea
            value={sample}
            onChange={(e) => setSample(e.target.value)}
            rows={2}
            placeholder="Stand in for the previous card's output. Leave blank to run with no upstream input."
            data-testid="wf-test-input"
          />
        </label>
        <div style={{ display: "flex", gap: 8 }}>
          {running ? (
            <button
              type="button"
              className="wf-btn wf-btn-danger"
              onClick={stop}
              data-testid="wf-test-stop"
            >
              Stop test
            </button>
          ) : (
            <button
              type="button"
              className="wf-btn wf-btn-primary"
              onClick={() => void run()}
              data-testid="wf-test-run"
            >
              Run test
            </button>
          )}
        </div>
        <small className="wf-field-hint">
          Runs only this card with your current (unsaved) edits — no chain, and
          this test is not recorded in run history.
        </small>
        {err && (
          <p className="wf-field-error" role="alert" data-testid="wf-test-error">
            <VisibleText text={err} />
          </p>
        )}
        {(running || output || done) && (
          <pre className="wf-run-output" data-testid="wf-test-output">
            {output ? <VisibleText text={output} /> : running ? "Running…" : "(no output)"}
          </pre>
        )}
      </div>
    </details>
  );
}
