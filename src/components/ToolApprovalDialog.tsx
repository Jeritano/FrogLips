import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Clock } from "lucide-react";
import type { ConfirmDecision } from "../lib/agent-loop/types";
import { rememberableCommand } from "../lib/agent-loop/approvals";
import { summarizeToolCall } from "../lib/agent-loop/dispatch";
import { buildConfirmDiff } from "../lib/agent-loop/diff";
import { isMcpToolName } from "../lib/agent-loop/mcp-tools";
import {
  approvalFields,
  countHidden,
  describeOrigin,
  revealHidden,
} from "../lib/agent-loop/approval-view";
import type { ApprovalRequest } from "../hooks/useApprovalQueue";
import { ConfirmDialog } from "./ConfirmDialog";

/** How long Allow stays inactive after a request appears. */
export const APPROVAL_ARM_MS = 700;

/** Longest diff preview shown; the cut is marked. */
const DIFF_PREVIEW_MAX = 64_000;

/** Text with every hidden, bidi or control character shown by name. */
export const Revealed = memo(function Revealed({ text }: { text: string }) {
  return (
    <>
      {revealHidden(text).map((p, i) =>
        p.hidden ? (
          <mark key={i} className="agent-hidden-char">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
});

const ConfirmDiff = memo(function ConfirmDiff({ diff }: { diff: string }) {
  return (
    <pre
      className="agent-confirm-args agent-confirm-diff"
      data-testid="agent-confirm-diff"
    >
      {diff.split("\n").map((line, i) => {
        const tone =
          line.startsWith("+") && !line.startsWith("+++")
            ? "add"
            : line.startsWith("-") && !line.startsWith("---")
              ? "del"
              : line.startsWith("@@")
                ? "hunk"
                : "";
        return (
          <div key={i} className={tone ? `diff-${tone}` : undefined}>
            {line ? <Revealed text={line} /> : " "}
          </div>
        );
      })}
    </pre>
  );
});

interface Props {
  request: ApprovalRequest;
  /** Requests waiting behind this one. */
  waiting: number;
  workspaceRoot: string | null;
  onDecide: (decision: ConfirmDecision) => void;
  /** Provider that receives screenshots, when the model runs off this Mac. */
  cloudProvider?: string | null;
}

/**
 * The approval window for one tool call. It shows every argument the call
 * runs with, in full, with hidden characters named, and who asked. Allow
 * becomes active after a short delay, and only once a long body has been
 * scrolled to its end. Mount it with `key={request.id}` so each request
 * starts with fresh choices.
 */
export function ToolApprovalDialog({
  request,
  waiting,
  workspaceRoot,
  onDecide,
  cloudProvider,
}: Props) {
  const { toolName, args, risk, context } = request;
  const egress = context?.egress;
  const [destructiveAck, setDestructiveAck] = useState(false);
  const [rememberPrefix, setRememberPrefix] = useState(false);
  const [trustRun, setTrustRun] = useState(false);
  const [allowHost, setAllowHost] = useState(false);
  const [armed, setArmed] = useState(false);
  const [mustScroll, setMustScroll] = useState(false);
  const [seenEnd, setSeenEnd] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setArmed(true), APPROVAL_ARM_MS);
    return () => clearTimeout(t);
  }, []);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (el && el.scrollHeight > el.clientHeight + 4) setMustScroll(true);
  }, []);

  const onBodyScroll = () => {
    const el = bodyRef.current;
    if (el && el.scrollTop + el.clientHeight >= el.scrollHeight - 4) {
      setSeenEnd(true);
    }
  };

  const fields = approvalFields(toolName, args, workspaceRoot);
  const diff = buildConfirmDiff(toolName, args, DIFF_PREVIEW_MAX);
  const hidden =
    fields.reduce((n, f) => n + countHidden(f.value), 0) +
    (diff ? countHidden(diff) : 0) +
    (egress ? countHidden(egress.url) : 0);
  const runChoices = context?.offersRunChoices !== false;
  const routine = runChoices
    ? rememberableCommand(toolName, args, risk, workspaceRoot)
    : null;
  const blocked =
    !armed || (risk === "destructive" && !destructiveAck) || (mustScroll && !seenEnd);

  const decide = (approve: boolean) => {
    if (approve && blocked) return;
    onDecide({
      approve,
      remember: approve && rememberPrefix,
      trustRun: approve && trustRun,
      allowHost: approve && allowHost,
      reason: approve ? "user_allow" : "user_deny",
    });
  };

  const timeout = toolName === "run_shell" ? args.timeout_secs : undefined;

  return (
    <ConfirmDialog
      ariaLabel={`Confirm tool ${toolName}`}
      data-testid="agent-confirm-modal"
      boxClassName={`risk-${risk}`}
      onDismiss={() => decide(false)}
      bodyRef={bodyRef}
      onBodyScroll={onBodyScroll}
      title={
        <>
          Allow <code>{toolName}</code>?
          {risk !== "normal" && (
            <span className={`agent-risk-badge risk-${risk}`}>{risk}</span>
          )}
          <div className="agent-confirm-origin" data-testid="agent-confirm-origin">
            Asked by {describeOrigin(context?.origin)}
            {waiting > 0 && ` · ${waiting} more waiting`}
          </div>
        </>
      }
      actions={
        <>
          {(!armed || (mustScroll && !seenEnd)) && (
            <span className="agent-confirm-hold" data-testid="agent-confirm-hold">
              {mustScroll && !seenEnd
                ? "Scroll to the end to enable Allow"
                : "Read the request first"}
            </span>
          )}
          <button
            data-testid="agent-confirm-deny"
            className="agent-confirm-deny"
            onClick={() => decide(false)}
          >
            Deny
          </button>
          <button
            data-testid="agent-confirm-allow"
            className="agent-confirm-allow"
            onClick={() => decide(true)}
            disabled={blocked}
          >
            Allow
          </button>
        </>
      }
    >
      {risk === "destructive" && (
        <>
          <div className="agent-risk-warning">
            ⚠ This action matches a known destructive pattern. Read it carefully
            before approving.
          </div>
          <label className="agent-confirm-remember agent-confirm-ack">
            <input
              type="checkbox"
              checked={destructiveAck}
              onChange={(e) => setDestructiveAck(e.target.checked)}
            />
            I have read this and accept the consequences
          </label>
        </>
      )}
      {toolName === "cu_screenshot" && cloudProvider && (
        <div className="agent-risk-warning" data-testid="cu-cloud-warning">
          This screenshot will be sent to {cloudProvider} with the next request.
          Hide anything private on screen first.
        </div>
      )}
      {typeof timeout === "number" && timeout > 60 && (
        <div className="agent-confirm-chip" data-testid="agent-confirm-long-running">
          <Clock size={16} /> Long-running ({timeout}s budget)
        </div>
      )}
      {toolName === "kill_process" && (
        <div className="agent-confirm-chip danger" data-testid="agent-confirm-kill">
          ⚠ Send SIG
          {typeof args.signal === "string" ? args.signal.toUpperCase() : "TERM"} to
          pid {typeof args.pid === "number" ? args.pid : "?"} — irreversible
        </div>
      )}
      {toolName === "delete_path" && (
        <div className="agent-confirm-chip danger" data-testid="agent-confirm-delete">
          ⚠ {args.recursive === true ? "Recursively delete" : "Delete"}{" "}
          <code>{typeof args.path === "string" ? args.path : "?"}</code> — cannot be
          undone unless captured by agent_undo. If this is a link, only the link is
          removed, not what it points to.
        </div>
      )}
      {toolName === "agent_undo" && (
        <div className="agent-confirm-chip danger" data-testid="agent-confirm-undo">
          ⚠ Revert the most recent agent file write (may delete a created file) —
          cannot be redone
        </div>
      )}
      {egress && (
        <div className="agent-risk-warning" data-testid="agent-confirm-egress">
          This would contact {egress.host} after the task has read files, results,
          answers or other content. The full address below, and any headers or
          body listed further down, are sent to that site:
          <pre className="agent-confirm-args" data-testid="agent-confirm-egress-url">
            <Revealed text={egress.url} />
          </pre>
        </div>
      )}
      <div className="agent-confirm-summary" data-testid="agent-confirm-summary">
        {summarizeToolCall(toolName, args)}
      </div>
      {hidden > 0 && (
        <div className="agent-risk-warning" data-testid="agent-confirm-hidden">
          This request contains {hidden} hidden, control or text-direction
          character{hidden === 1 ? "" : "s"}, shown as ⟦…⟧ below.
        </div>
      )}
      {isMcpToolName(toolName) && (
        <div className="agent-confirm-note">
          Every argument below is sent to the MCP server.
        </div>
      )}
      {fields.length > 0 && (
        <dl className="agent-confirm-fields" data-testid="agent-confirm-fields">
          {fields.map((f) => (
            <div key={f.key} className="agent-confirm-field">
              <dt>{f.label}</dt>
              <dd data-testid={`agent-confirm-field-${f.key}`}>
                {f.block ? (
                  <pre className="agent-confirm-args">
                    <Revealed text={f.value} />
                  </pre>
                ) : (
                  <code>
                    <Revealed text={f.value} />
                  </code>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {diff != null && <ConfirmDiff diff={diff} />}
      {egress && (
        <label className="agent-confirm-remember" data-testid="agent-confirm-allow-host">
          <input
            type="checkbox"
            checked={allowHost}
            onChange={(e) => setAllowHost(e.target.checked)}
          />
          Allow {egress.host} for this run
        </label>
      )}
      {routine && (
        <label className="agent-confirm-remember">
          <input
            type="checkbox"
            checked={rememberPrefix}
            onChange={(e) => setRememberPrefix(e.target.checked)}
          />
          Also approve <code>{routine}</code> this session (that exact command
          form only)
        </label>
      )}
      {/* Per-run trust: normal-risk calls only; irreversible actions,
          programs and scripts, and new sites still ask. */}
      {risk === "normal" && runChoices && (
        <label className="agent-confirm-remember" data-testid="agent-confirm-trust-run">
          <input
            type="checkbox"
            checked={trustRun}
            onChange={(e) => setTrustRun(e.target.checked)}
          />
          Allow remaining routine actions for this task (this run only; deletes,
          programs and scripts, and new sites still ask)
        </label>
      )}
    </ConfirmDialog>
  );
}
