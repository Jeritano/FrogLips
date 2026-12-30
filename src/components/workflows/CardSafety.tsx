/* ── What a card may do ───────────────────────────────────────────────────
 *
 * The Arm banner and the approvals shown in the card editor. Everything here is
 * read from `capabilities.ts`, the same code the runner enforces, so the user
 * approves what will actually happen.
 */

import { useState, type ReactNode } from "react";
import type { WorkflowCard } from "../../types";
import { WORKFLOW_NODE_TYPES } from "../../types";
import type { loadAllPresets } from "../../lib/agent-presets";
import type { WorkspaceStatus } from "../../lib/tauri-api";
import { workspaceUnavailableReason } from "../../lib/run-lease";
import {
  cardAllowlist,
  cardModels,
  cardVerifyCommand,
  canReachWeb,
  hasSiteChoice,
  hostsNamedIn,
  inexactHostsInPrompt,
  needsAnySite,
  needsPersonTools,
  reachesNetworkDirectly,
  readsAndReachesWeb,
  routeGrants,
  sendsWebRequests,
  type Allowlist,
} from "../../lib/workflow/capabilities";
import {
  verifyCommandProblem,
  visibleCommandText,
} from "../../lib/workflow/command-text";
import { fieldsWithHiddenChars } from "../../lib/workflow/card-text";
import { VisibleText } from "../VisibleText";
import {
  approveForWorkspace,
  needsWorkspaceApproval,
  workspaceKey,
  workspaceLabel,
  workspaceStatusLabel,
} from "../../lib/workflow/review";

type Presets = ReturnType<typeof loadAllPresets>;

interface SafetyProps {
  card: WorkflowCard;
  presets: Presets;
  /** Cards that run before this one; their output reaches it. */
  upstream: readonly WorkflowCard[];
  /** The live workspace. undefined = not known yet. */
  workspace: WorkspaceStatus | undefined;
  onChange: (patch: Partial<WorkflowCard>) => void;
}

/**
 * Approve `card` for the live workspace. Nothing is recorded while the folder
 * is not known yet or not available.
 */
export function approvedHere(
  card: WorkflowCard,
  workspace: WorkspaceStatus | undefined,
): WorkflowCard {
  return workspace === undefined || workspace.unavailable
    ? card
    : approveForWorkspace(card, workspace.workspace_root);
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

/** Whether the card can reach the web and from where, and the site choice. */
function WebAccess({
  card,
  presets,
  upstream,
  onChange,
}: Omit<SafetyProps, "workspace">) {
  const local = readsAndReachesWeb(card, presets, upstream);
  const tools = sendsWebRequests(card, presets);
  const direct = reachesNetworkDirectly(card, presets);
  const mustAllow = needsAnySite(card, presets);
  const hosts = hostsNamedIn(card.prompt);
  const inexact = inexactHostsInPrompt(card.prompt);
  return (
    <div data-testid="wf-egress">
      <Line>
        {local
          ? "This card can see data from this Mac (or text from an earlier card that can) and can also reach the web, so that data could be sent out."
          : "This card can reach the web."}
      </Line>
      {direct && (
        <Line>
          Shell commands and MCP tools it runs reach the network on their own;
          the site limit below does not cover them.
        </Line>
      )}
      {(tools || mustAllow) && (
        <>
          <label className="wf-field wf-field-check">
            <input
              type="checkbox"
              data-testid="wf-egress-ack"
              checked={card.egressAck === true}
              onChange={(e) => onChange({ egressAck: e.target.checked })}
            />
            <span>Let it send requests to any site.</span>
          </label>
          <p
            className={mustAllow ? "wf-field-hint wf-sched-warn" : "wf-field-hint"}
            data-testid="wf-egress-hint"
          >
            {mustAllow
              ? "Unticked, this card does not run: its shell commands and MCP tools run without asking, can read data from this Mac, and nothing keeps them to named sites. A manual run asks you first; a scheduled run is skipped."
              : hosts.length > 0
                ? `Unticked: once it has read local data, a web page or another card's text, it only contacts these sites, taken from its instructions: ${hosts.join(", ")}.`
                : "Unticked: once it has read local data, a web page or another card's text, its requests are refused, because its instructions name no site."}
          </p>
          {!mustAllow && inexact.length > 0 && (
            <p className="wf-field-hint" data-testid="wf-egress-inexact">
              {`These addresses in its instructions name no exact site, so they do not count: ${inexact.join(", ")}.`}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** The verify command exactly as it runs, with nothing out of sight. */
function VerifyCommand({
  command,
  seen,
  onSeen,
}: {
  command: string;
  seen: boolean;
  onSeen: (yes: boolean) => void;
}) {
  const problem = verifyCommandProblem(command);
  return (
    <div>
      <Line>
        Runs this command on your Mac ({command.length} characters):
      </Line>
      <pre
        data-testid="wf-review-verify"
        style={{
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
          margin: 0,
          fontSize: 12,
        }}
      >
        {visibleCommandText(command)}
      </pre>
      {problem ? (
        <p className="wf-field-error" data-testid="wf-review-verify-problem">
          {problem} It will not run until the card is edited.
        </p>
      ) : (
        <label className="wf-field wf-field-check">
          <input
            type="checkbox"
            data-testid="wf-review-verify-ack"
            checked={seen}
            onChange={(e) => onSeen(e.target.checked)}
          />
          <span>I have read this whole command and want it to run.</span>
        </label>
      )}
    </div>
  );
}

/** Card text holding characters that do not show in the editor, written out.
 *  A run removes them before the model reads the card. */
function HiddenText({ card }: { card: WorkflowCard }) {
  const fields = fieldsWithHiddenChars(card);
  if (fields.length === 0) return null;
  const total = fields.reduce((n, f) => n + f.count, 0);
  return (
    <div data-testid="wf-review-hidden">
      <Line>
        <strong>
          Its text holds {total} hidden character{total === 1 ? "" : "s"}
        </strong>{" "}
        that do not show in the editor. They are marked below and are removed
        before the model reads the card. Someone may have meant to slip
        instructions past you.
      </Line>
      {fields.map((f, i) => (
        <div key={`${i}:${f.label}`}>
          <Line>{f.label}:</Line>
          <pre
            style={{
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              margin: 0,
              fontSize: 12,
            }}
          >
            <VisibleText text={f.text} />
          </pre>
        </div>
      ))}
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
  workspace,
  onChange,
}: SafetyProps) {
  const nodeType = card.nodeType ?? "agent";
  const verify = cardVerifyCommand(card);
  // The tick belongs to the exact text it was given for; an edit clears it.
  const [seenCommand, setSeenCommand] = useState<string | null>(null);
  const verifySeen = verify != null && seenCommand === verify;
  const web = canReachWeb(card, presets);
  const personOnly = needsPersonTools(card, presets);
  const role = presets.find((p) => p.id === card.preset)?.name ?? card.preset;
  const unavailable = workspace ? workspaceUnavailableReason(workspace) : null;
  const verifyProblem = verify ? verifyCommandProblem(verify) : null;
  const blocked =
    unavailable ??
    (verifyProblem
      ? "Edit the verify command first."
      : verify && !verifySeen
        ? "Tick the box under the command first."
        : null);

  function arm() {
    if (blocked) return;
    const approved = approvedHere(card, workspace);
    onChange({
      needsReview: false,
      armedWorkspace: approved.armedWorkspace ?? null,
      ...(hasSiteChoice(card, presets)
        ? { egressAck: card.egressAck === true }
        : {}),
    });
  }

  return (
    <div className="wf-review-banner" role="alert">
      <p className="wf-review-banner-title">
        ⚠ {card.origin ? AUTHOR[card.origin] : "This card was not written by you."}{" "}
        It needs review before it can run.
      </p>
      <HiddenText card={card} />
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
            : "asks once before each run you start; refused in scheduled runs"}
        </strong>
      </Line>
      {personOnly.length > 0 && (
        <Line>
          Ask you about every call in a run you start, and are refused in
          scheduled runs, because they keep something after the run:
          <Tools tools={personOnly} />
        </Line>
      )}
      {verify && (
        <VerifyCommand
          command={verify}
          seen={verifySeen}
          onSeen={(yes) => setSeenCommand(yes ? verify : null)}
        />
      )}
      <Line>
        Folder: <strong>{folderText(workspace)}</strong>
      </Line>
      {web && (
        <WebAccess
          card={card}
          presets={presets}
          upstream={upstream}
          onChange={onChange}
        />
      )}
      <button
        type="button"
        className="wf-btn wf-review-arm"
        onClick={arm}
        disabled={blocked != null}
        title={blocked ?? "Arm this card"}
      >
        Arm this card
      </button>
      {unavailable && <p className="wf-field-hint wf-sched-warn">{unavailable}</p>}
    </div>
  );
}

function folderText(workspace: WorkspaceStatus | undefined): string {
  return workspace === undefined ? "loading…" : workspaceStatusLabel(workspace);
}

/** The same approvals for a card that needs no review. */
export function CardApprovals({
  card,
  presets,
  upstream,
  workspace,
  onChange,
}: SafetyProps) {
  const web = canReachWeb(card, presets);
  const acts = workspace !== undefined && needsWorkspaceApproval(card);
  const unavailable = acts && workspace ? workspaceUnavailableReason(workspace) : null;
  const otherFolder =
    acts &&
    !unavailable &&
    (card.armedWorkspace ?? null) !== workspaceKey(workspace?.workspace_root);
  if (!web && !otherFolder && !unavailable) return null;
  return (
    <div className="wf-field" data-testid="wf-approvals">
      {unavailable && (
        <p className="wf-field-hint wf-sched-warn" data-testid="wf-folder-unavailable">
          {unavailable} This card does not run until it is back.
        </p>
      )}
      {otherFolder && workspace && (
        <>
          <p className="wf-field-hint wf-sched-warn">
            {card.armedWorkspace == null
              ? "This card acts without asking, but no folder is approved for it yet."
              : `This card is approved for ${workspaceLabel(card.armedWorkspace)}.`}{" "}
            The current folder is {workspaceLabel(workspace.workspace_root)}.
            Scheduled runs are refused until you approve it.
          </p>
          <button
            type="button"
            className="wf-btn"
            data-testid="wf-approve-folder"
            onClick={() =>
              onChange({ armedWorkspace: workspaceKey(workspace.workspace_root) })
            }
          >
            Approve for this folder
          </button>
        </>
      )}
      {web && (
        <WebAccess
          card={card}
          presets={presets}
          upstream={upstream}
          onChange={onChange}
        />
      )}
    </div>
  );
}
