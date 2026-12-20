/* ── What a card may do ───────────────────────────────────────────────────
 *
 * The Arm banner and the approvals shown in the card editor. Everything here is
 * read from `capabilities.ts`, the same code the runner enforces, so the user
 * approves what will actually happen.
 */

import type { ReactNode } from "react";
import type { WorkflowCard } from "../../types";
import { WORKFLOW_NODE_TYPES } from "../../types";
import type { loadAllPresets } from "../../lib/agent-presets";
import {
  cardAllowlist,
  cardModels,
  cardVerifyCommand,
  hostsNamedIn,
  readsAndReachesWeb,
  routeGrants,
  type Allowlist,
} from "../../lib/workflow/capabilities";
import {
  approveForWorkspace,
  needsWorkspaceApproval,
  workspaceKey,
  workspaceLabel,
} from "../../lib/workflow/review";

type Presets = ReturnType<typeof loadAllPresets>;

interface SafetyProps {
  card: WorkflowCard;
  presets: Presets;
  /** Cards that run before this one; their output reaches it. */
  upstream: readonly WorkflowCard[];
  /** The live workspace. undefined = not known yet. */
  workspaceRoot: string | null | undefined;
  onChange: (patch: Partial<WorkflowCard>) => void;
}

/** Approve `card` for the live workspace when it is known. */
export function approvedHere(
  card: WorkflowCard,
  workspaceRoot: string | null | undefined,
): WorkflowCard {
  return workspaceRoot === undefined
    ? card
    : approveForWorkspace(card, workspaceRoot);
}

function Tools({ tools }: { tools: Allowlist }) {
  if (tools == null) {
    return (
      <strong>
        {" "}
        every tool, including shell commands, file changes, the web and connected
        MCP servers
      </strong>
    );
  }
  if (tools.length === 0) {
    return <span className="wf-review-banner-none"> none</span>;
  }
  return (
    <span className="wf-review-banner-tools">
      {tools.map((t) => (
        <code key={t} className="wf-review-banner-tool">
          {t}
        </code>
      ))}
    </span>
  );
}

function Line({ children }: { children: ReactNode }) {
  return <p className="wf-review-banner-line">{children}</p>;
}

/** The tick box for a card that can read this Mac and reach the web. */
function WebAccess({ card, onChange }: Pick<SafetyProps, "card" | "onChange">) {
  const hosts = hostsNamedIn(card.prompt);
  return (
    <div data-testid="wf-egress">
      <Line>
        This card can see data from this Mac (or text from an earlier card that
        can) and can also reach the web, so that data could be sent out.
      </Line>
      <label className="wf-field wf-field-check">
        <input
          type="checkbox"
          data-testid="wf-egress-ack"
          checked={card.egressAck === true}
          onChange={(e) => onChange({ egressAck: e.target.checked })}
        />
        <span>Let it send requests to any site.</span>
      </label>
      <p className="wf-field-hint">
        {hosts.length > 0
          ? `Unticked: only sites named in its instructions (${hosts.join(", ")}).`
          : "Unticked: requests are refused once such data is in the run, because its instructions name no site."}
      </p>
    </div>
  );
}

const AUTHOR = {
  imported: "This card was imported. Someone else may have written it.",
  assistant: "This card was written by the assistant.",
} as const;

/**
 * Shown while a card waits for review. Only "Arm this card" clears that; saving
 * does not, and nothing runs the card or loads its model until then.
 */
export function ReviewBanner({
  card,
  presets,
  upstream,
  workspaceRoot,
  onChange,
}: SafetyProps) {
  const nodeType = card.nodeType ?? "agent";
  const verify = cardVerifyCommand(card);
  const combination = readsAndReachesWeb(card, presets, upstream);
  const role = presets.find((p) => p.id === card.preset)?.name ?? card.preset;

  function arm() {
    const approved = approvedHere(card, workspaceRoot);
    onChange({
      needsReview: false,
      armedWorkspace: approved.armedWorkspace ?? null,
      ...(combination ? { egressAck: card.egressAck === true } : {}),
    });
  }

  return (
    <div className="wf-review-banner" role="alert">
      <p className="wf-review-banner-title">
        ⚠ {card.origin ? AUTHOR[card.origin] : "This card was not written by you."}{" "}
        It needs review before it can run.
      </p>
      {nodeType !== "agent" && (
        <Line>
          Node type:{" "}
          <strong>
            {WORKFLOW_NODE_TYPES.find((nt) => nt.value === nodeType)?.label ??
              nodeType}
          </strong>
        </Line>
      )}
      <Line>
        {card.tools.length > 0 ? "Tools:" : `Tools from the ${role} role:`}
        <Tools tools={cardAllowlist(card, presets)} />
      </Line>
      {routeGrants(card, presets).map((r, i) => (
        <Line key={`${i}:${r.label}`}>
          Route &quot;{r.label}&quot; ({r.role}):
          <Tools tools={r.tools} />
        </Line>
      ))}
      {cardModels(card).map((m, i) => (
        <Line key={`${i}:${m.purpose}`}>
          {m.purpose} model:{" "}
          <strong>{m.model ?? "whichever model is loaded"}</strong>
          {m.backend ? ` on ${m.backend}` : ""}
        </Line>
      ))}
      <Line>
        Schedule: <strong>{card.schedule || "none"}</strong>
      </Line>
      <Line>
        Approvals:{" "}
        <strong>
          {card.unattended
            ? "runs its tools without asking"
            : "tools that need approval are refused"}
        </strong>
      </Line>
      {verify && (
        <div>
          <Line>Runs this command on your Mac:</Line>
          <pre
            data-testid="wf-review-verify"
            style={{
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              maxHeight: 200,
              overflow: "auto",
              margin: 0,
              fontSize: 12,
            }}
          >
            {verify}
          </pre>
        </div>
      )}
      <Line>
        Folder: <strong>{folderText(workspaceRoot)}</strong>
      </Line>
      {combination && <WebAccess card={card} onChange={onChange} />}
      <button type="button" className="wf-btn wf-review-arm" onClick={arm}>
        Arm this card
      </button>
    </div>
  );
}

function folderText(root: string | null | undefined): string {
  return root === undefined ? "loading…" : workspaceLabel(root);
}

/** The same approvals for a card that needs no review. */
export function CardApprovals({
  card,
  presets,
  upstream,
  workspaceRoot,
  onChange,
}: SafetyProps) {
  const combination = readsAndReachesWeb(card, presets, upstream);
  const otherFolder =
    workspaceRoot !== undefined &&
    needsWorkspaceApproval(card) &&
    (card.armedWorkspace ?? null) !== workspaceKey(workspaceRoot);
  if (!combination && !otherFolder) return null;
  return (
    <div className="wf-field" data-testid="wf-approvals">
      {otherFolder && (
        <>
          <p className="wf-field-hint wf-sched-warn">
            {card.armedWorkspace == null
              ? "This card acts without asking, but no folder is approved for it yet."
              : `This card is approved for ${workspaceLabel(card.armedWorkspace)}.`}{" "}
            The current folder is {workspaceLabel(workspaceRoot)}. Scheduled runs
            are refused until you approve it.
          </p>
          <button
            type="button"
            className="wf-btn"
            data-testid="wf-approve-folder"
            onClick={() =>
              onChange({ armedWorkspace: workspaceKey(workspaceRoot) })
            }
          >
            Approve for this folder
          </button>
        </>
      )}
      {combination && <WebAccess card={card} onChange={onChange} />}
    </div>
  );
}
