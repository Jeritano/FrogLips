import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Clock } from "lucide-react";
import type { ConfirmDecision } from "../lib/agent-loop/types";
import { rememberableCommand } from "../lib/agent-loop/approvals";
import { summarizeToolCall } from "../lib/agent-loop/dispatch";
import { isMcpToolName } from "../lib/agent-loop/mcp-tools";
import { personOnlyReasons } from "../lib/agent-loop/person-only";
import { STOP_TEXT } from "../lib/agent-loop/full-access";
import { describeUndo } from "../lib/agent-loop/undo-target";
import { shownPage } from "../lib/agent-loop/browser-page";
import {
  approvalView,
  countHidden,
  describeOrigin,
  revealHidden,
} from "../lib/agent-loop/approval-view";
import { revealedLabels } from "../lib/hidden-text";
import type { ApprovalRequest } from "../hooks/useApprovalQueue";
import { requestAttentionIfAway } from "../lib/attention";
import type { RequestCover } from "../types";
import { api } from "../lib/tauri-api";
import { COVER_CHECK_MS, windowOver } from "../lib/request-cover";
import { ConfirmDialog } from "./ConfirmDialog";

/** How long Allow and every choice stay inactive after a request appears, or
 *  after the last pointer, wheel or key input during that time. */
export const APPROVAL_ARM_MS = 700;

/** Longest diff drawn line by line in color; a longer one is shown in full
 *  as plain text, so a large write cannot stall the window. */
export const DIFF_COLOR_MAX = 64_000;

/** Content past a box's bottom by no more than this (pixels) counts as shown. */
const EDGE_SLACK = 4;

const SCROLLS = new Set(["auto", "scroll", "overlay"]);

/** Every box in `root`, `root` included, that the user can scroll down.
 *  Width never counts: all text in the window wraps, and a box a few pixels
 *  too wide (its own scroll bar can cause that) has no visible way to be
 *  scrolled sideways, which would leave Allow inactive for good. */
function scrollBoxes(root: HTMLElement): HTMLElement[] {
  return [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))].filter(
    (el) =>
      el.scrollHeight > el.clientHeight + EDGE_SLACK &&
      SCROLLS.has(getComputedStyle(el).overflowY),
  );
}

/** True when the last line of the box is in view. */
function endInView(el: HTMLElement): boolean {
  return el.scrollTop + el.clientHeight >= el.scrollHeight - EDGE_SLACK;
}

/** Input that shows the person moved the content themselves: a wheel or
 *  trackpad, touch, a key, or a press on a scroll bar. */
const PERSON_INPUT = ["wheel", "touchstart", "touchmove", "keydown", "pointerdown"] as const;

/**
 * False until the request has been on screen for {@link APPROVAL_ARM_MS} with
 * no pointer, wheel, touch or key input anywhere in the window; input that
 * arrives earlier starts the wait again. False again while `held`; the wait
 * then starts anew. `onArm` runs just before it turns true. The ref is true
 * from the same moment, for event handlers.
 */
function useArmed(onArm: () => void, held: boolean): [boolean, RefObject<boolean>] {
  const [armed, setArmed] = useState(false);
  const armedRef = useRef(false);
  const onArmRef = useRef(onArm);
  useEffect(() => {
    onArmRef.current = onArm;
  });
  useEffect(() => {
    if (held) return;
    const arm = () => {
      onArmRef.current();
      armedRef.current = true;
      setArmed(true);
    };
    let timer = setTimeout(arm, APPROVAL_ARM_MS);
    const restart = () => {
      if (armedRef.current) return;
      clearTimeout(timer);
      timer = setTimeout(arm, APPROVAL_ARM_MS);
    };
    const opts = { capture: true, passive: true } as const;
    for (const t of PERSON_INPUT) document.addEventListener(t, restart, opts);
    return () => {
      clearTimeout(timer);
      for (const t of PERSON_INPUT) document.removeEventListener(t, restart, { capture: true });
      armedRef.current = false;
      setArmed(false);
    };
  }, [held]);
  return [armed, armedRef];
}

/**
 * The program an agent's command started that has a window over the request,
 * looked for as long as the request is open: the person may then be reading
 * something else than what they would allow. `look` looks once more at once.
 */
function useCover(
  bodyRef: RefObject<HTMLDivElement | null>,
): [RequestCover | null, () => Promise<RequestCover | null>] {
  const [cover, setCover] = useState<RequestCover | null>(null);
  const look = useCallback(async () => {
    const box = bodyRef.current?.closest('[role="dialog"]');
    const found = box ? await windowOver(box) : null;
    setCover((was) => (was?.pid === found?.pid && was?.name === found?.name ? was : found));
    return found;
  }, [bodyRef]);
  useEffect(() => {
    let open = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = async () => {
      await look();
      if (open) timer = setTimeout(() => void next(), COVER_CHECK_MS);
    };
    void next();
    return () => {
      open = false;
      clearTimeout(timer);
    };
  }, [look]);
  return [cover, look];
}

/**
 * True while some scrolling box in `bodyRef` (the body or any box inside it:
 * diff, address, arguments) has not yet been shown to its end by the person.
 * A box counts as shown only once the person has scrolled or used the keyboard
 * inside the body after the window armed, so a scroll the page makes by
 * itself, or input that arrived as the window opened, never counts. Measured
 * when the window opens, whenever its size or content size changes, and on
 * every scroll inside it.
 */
function useUnreadContent(
  bodyRef: RefObject<HTMLDivElement | null>,
  armedRef: RefObject<boolean>,
): boolean {
  const [unread, setUnread] = useState(false);
  const boxes = useRef<HTMLElement[]>([]);
  const seen = useRef(new WeakSet<HTMLElement>());
  const personMoved = useRef(false);

  const recheck = useCallback(() => {
    let left = 0;
    for (const el of boxes.current) {
      if (seen.current.has(el)) continue;
      if (personMoved.current && endInView(el)) seen.current.add(el);
      else left += 1;
    }
    setUnread(left > 0);
  }, []);

  useLayoutEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    const measure = () => {
      boxes.current = scrollBoxes(root);
      recheck();
    };
    // Scrolling input over a box already at its end moves nothing and fires
    // no scroll, so look again once the input has taken effect.
    let frame = 0;
    const onPerson = (e: Event) => {
      if (!armedRef.current) return;
      personMoved.current = true;
      if (e.type === "pointerdown") return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(recheck);
    };
    measure();
    const opts = { capture: true, passive: true } as const;
    root.addEventListener("scroll", recheck, opts);
    for (const t of PERSON_INPUT) root.addEventListener(t, onPerson, opts);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(root);
      for (const child of Array.from(root.children)) observer.observe(child);
    }
    return () => {
      root.removeEventListener("scroll", recheck, { capture: true });
      for (const t of PERSON_INPUT) root.removeEventListener(t, onPerson, { capture: true });
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [bodyRef, armedRef, recheck]);

  return unread;
}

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
  if (diff.length > DIFF_COLOR_MAX) {
    return (
      <pre
        className="agent-confirm-args agent-confirm-diff"
        data-testid="agent-confirm-diff"
      >
        <Revealed text={diff} />
      </pre>
    );
  }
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

/** The bundle an app launch by name starts, or why it would not start. */
type AppLookup =
  | { state: "finding" }
  | { state: "found"; path: string; signer: string | null }
  | { state: "refused"; message: string };

/** The message of a native error, which arrives as `{kind, message}` JSON. */
function nativeMessage(e: unknown): string {
  const s = String((e as { message?: unknown })?.message ?? e);
  try {
    const parsed: unknown = JSON.parse(s);
    if (parsed && typeof parsed === "object" && "message" in parsed) {
      return String((parsed as { message: unknown }).message);
    }
  } catch {
    /* plain text */
  }
  return s;
}

/** Look up, for an `open_app` request (`name` set), which bundle it starts. */
function useAppLookup(name: string | null): AppLookup | null {
  const [found, setFound] = useState<AppLookup | null>(
    name == null ? null : { state: "finding" },
  );
  useEffect(() => {
    if (name == null) return;
    let live = true;
    Promise.resolve()
      .then(() => api.agentResolveApp(name))
      .then(
      (r) => live && setFound({ state: "found", path: r.path, signer: r.signer }),
      (e: unknown) => live && setFound({ state: "refused", message: nativeMessage(e) }),
    );
    return () => {
      live = false;
    };
  }, [name]);
  return found;
}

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
 * runs with, in full, with hidden characters named, and who asked. Allow and
 * every choice become active after a short delay with no input, and Allow only
 * once the person has scrolled every scrolling part of the window to its end
 * and while no program the agent started has a window over the request.
 * Every choice is off when the window becomes active. Mount it with
 * `key={request.id}` so each request starts with fresh choices.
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
  const undoTarget = context?.undo;
  const killTarget = context?.kill;
  const page = context?.page != null ? shownPage(context.page) : null;
  const [destructiveAck, setDestructiveAck] = useState(false);
  const [rememberPrefix, setRememberPrefix] = useState(false);
  const [trustRun, setTrustRun] = useState(false);
  const [allowHost, setAllowHost] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [cover, lookForCover] = useCover(bodyRef);
  // Nothing chosen before the window armed survives it.
  const [armed, armedRef] = useArmed(() => {
    setDestructiveAck(false);
    setRememberPrefix(false);
    setTrustRun(false);
    setAllowHost(false);
  }, cover != null);
  /** A choice changes only once the window is armed. */
  const choose = (set: (v: boolean) => void) => (e: { target: { checked: boolean } }) => {
    if (armedRef.current) set(e.target.checked);
  };
  const denyRef = useRef<HTMLButtonElement>(null);
  const unread = useUnreadContent(bodyRef, armedRef);
  const app = useAppLookup(toolName === "open_app" ? String(args.name ?? "") : null);
  const finding = app?.state === "finding";
  const desktop = context?.computerUse;
  const personOnly = personOnlyReasons(toolName, args);
  // Every MCP call has the highest risk, because a server describes its own
  // tools. The window says that nobody checked it, not that it destroys things.
  const outside = isMcpToolName(toolName);
  const look = outside ? "privileged" : risk;

  useEffect(requestAttentionIfAway, []);

  // The window opens with focus on Deny, outside the body, and the body at its
  // top: opening it never scrolls the request or ticks a choice by keyboard.
  useEffect(() => {
    denyRef.current?.focus({ preventScroll: true });
  }, []);

  const { fields, diff, hidden } = useMemo(() => {
    const view = approvalView(toolName, args, workspaceRoot);
    const hidden =
      view.fields.reduce((n, f) => n + countHidden(f.value), 0) +
      (view.diff ? countHidden(view.diff) : 0) +
      (egress ? countHidden(egress.url) : 0) +
      (undoTarget ? countHidden(describeUndo(undoTarget)) : 0) +
      (killTarget
        ? countHidden(`${killTarget.name}${killTarget.path ?? ""}${killTarget.command}`)
        : 0) +
      (page ? countHidden(page) : 0);
    return { ...view, hidden };
  }, [toolName, args, workspaceRoot, egress, undoTarget, killTarget, page]);
  const runChoices = context?.offersRunChoices !== false;
  const routine = runChoices
    ? rememberableCommand(toolName, args, risk, workspaceRoot)
    : null;
  const blocked =
    !armed || (risk === "destructive" && !destructiveAck) || unread || finding;

  // True while an Allow looks for a cover one last time.
  const looking = useRef(false);
  const decide = async (approve: boolean) => {
    if (approve) {
      if (blocked || !armedRef.current || looking.current) return;
      looking.current = true;
      const covered = await lookForCover();
      looking.current = false;
      if (covered) return;
    }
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
      boxClassName={`risk-${look}`}
      onDismiss={() => void decide(false)}
      outsideClickDismisses={false}
      autoFocus={false}
      bodyRef={bodyRef}
      bodyLabel="Request details"
      title={
        <>
          Allow <code>{toolName}</code>?
          {risk !== "normal" && (
            <span className={`agent-risk-badge risk-${look}`}>
              {outside ? "outside tool" : risk}
            </span>
          )}
          <div className="agent-confirm-origin" data-testid="agent-confirm-origin">
            Asked by {describeOrigin(context?.origin)}
            {waiting > 0 && ` · ${waiting} more waiting`}
          </div>
        </>
      }
      actions={
        <>
          {(!armed || unread || finding) && (
            <span className="agent-confirm-hold" data-testid="agent-confirm-hold">
              {cover
                ? "Another window covers this"
                : unread
                  ? "Scroll to the end to enable Allow"
                  : finding
                    ? "Finding the app…"
                  : "Read the request first"}
            </span>
          )}
          <button
            ref={denyRef}
            data-testid="agent-confirm-deny"
            className="agent-confirm-deny"
            onClick={() => void decide(false)}
          >
            Deny
          </button>
          <button
            data-testid="agent-confirm-allow"
            className="agent-confirm-allow"
            onClick={() => void decide(true)}
            disabled={blocked}
          >
            Allow
          </button>
        </>
      }
    >
      {cover && (
        <div className="agent-risk-warning" role="alert" data-testid="agent-confirm-cover">
          A window of{" "}
          <strong>
            <Revealed text={cover.name || "an unnamed program"} />
          </strong>
          , which the agent started, is over this request, so part of what you see
          may not be the request. Move or close that window to answer, or stop the
          program.{" "}
          <button
            type="button"
            data-testid="agent-confirm-stop-cover"
            onClick={() =>
              void api
                .agentStopCover(cover.pid)
                .catch(() => false)
                .then(lookForCover)
            }
          >
            Stop {revealedLabels(cover.name || "the program")}
          </button>
        </div>
      )}
      {context?.fullAccessStop && (
        <div className="agent-confirm-note" data-testid="agent-confirm-full-access">
          {STOP_TEXT[context.fullAccessStop]}
        </div>
      )}
      {risk === "destructive" && (
        <>
          <div className="agent-risk-warning">
            {outside
              ? "This tool runs in an MCP server, outside Froglips. Froglips cannot check what it does with the request, so allow it only if you trust that server."
              : "⚠ This action can delete something, or change protected files or settings. Read it carefully before approving."}
          </div>
          <label className="agent-confirm-remember agent-confirm-ack">
            <input
              type="checkbox"
              checked={destructiveAck}
              disabled={!armed}
              onChange={choose(setDestructiveAck)}
            />
            I have read this and accept the consequences
          </label>
        </>
      )}
      {desktop?.app && (
        <div className="agent-confirm-chip" data-testid="agent-confirm-input-app">
          Goes to <strong>{desktop.app.name || "an unnamed app"}</strong>
          {desktop.app.bundle_id ? <> (<code>{desktop.app.bundle_id}</code>)</> : null}{" "}
          only: it is brought to the front first, and nothing is typed into Froglips.
        </div>
      )}
      {desktop?.points && desktop.points.length > 0 && (
        <div className="agent-confirm-chip" data-testid="agent-confirm-points">
          {desktop.points.map((p, i) => (
            <span key={i}>
              {i > 0 ? " · " : ""}
              At {p.x}, {p.y}: <strong>{p.owner}</strong>
            </span>
          ))}
        </div>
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
          {killTarget ? (
            <>
              ⚠ Send SIG{killTarget.signal} to{" "}
              <strong>
                <Revealed text={killTarget.name} />
              </strong>{" "}
              (process {killTarget.pid}) — irreversible. What it has not saved is
              lost.
            </>
          ) : (
            <>⚠ The process this would signal could not be named</>
          )}
        </div>
      )}
      {toolName === "kill_process" && killTarget && (
        <div className="agent-confirm-note" data-testid="agent-confirm-kill-program">
          {killTarget.path ? (
            <>
              Program:{" "}
              <code>
                <Revealed text={killTarget.path} />
              </code>
            </>
          ) : (
            <>Its program file is gone, as after a rebuild</>
          )}
          {killTarget.command && (
            <>
              . Started as, in its own words:{" "}
              <code>
                <Revealed text={killTarget.command} />
              </code>
            </>
          )}
        </div>
      )}
      {toolName === "delete_path" && (
        <div className="agent-confirm-chip danger" data-testid="agent-confirm-delete">
          ⚠ {args.recursive === true ? "Recursively delete" : "Delete"}{" "}
          <code>{typeof args.path === "string" ? args.path : "?"}</code> —{" "}
          {args.recursive === true
            ? "agent_undo can bring a folder back only if it holds no links, no .git folder, no more than 1000 files and folders, no file over 4 MiB and no more than 32 MiB of files in all."
            : "agent_undo can bring back a file of up to 4 MiB or an empty folder."}{" "}
          The result says whether it can. If this is a link, only the link is
          removed, not what it points to, and undo cannot put it back.
        </div>
      )}
      {personOnly.includes("env-file") && (
        <div className="agent-risk-warning" data-testid="agent-confirm-env">
          Creates a new settings file (.env). One that is already there is never
          replaced, and the agent cannot read this one back. Programs run in that
          folder may load these values, so check each one.
        </div>
      )}
      {personOnly.includes("local-app") && (
        <div className="agent-risk-warning" data-testid="agent-confirm-local-app">
          Opens a page from a program running on this Mac, and the agent sees what
          it shows. Allow it only if you know what runs at this address.
        </div>
      )}
      {personOnly.includes("ollama") && (
        <div className="agent-risk-warning" data-testid="agent-confirm-ollama">
          This program may use your Ollama models. Ollama cannot limit what a
          program does with them: a bad one could also change or delete your
          models.
        </div>
      )}
      {personOnly.includes("mac") && (
        <div className="agent-risk-warning" data-testid="agent-confirm-mac">
          This command may attach and change disks, read and set your clipboard, and
          change app settings. The sandbox cannot limit what it does with them, so a
          bad one could reach things the sandbox protects.
        </div>
      )}
      {toolName === "open_result" && (
        <div className="agent-confirm-note" data-testid="agent-confirm-open-result">
          Opens in your own apps, outside the agent's sandbox. A web page opens in
          your normal browser, where its code runs and can use the internet.
          Programs and unknown file types are only shown in Finder.
        </div>
      )}
      {app?.state === "found" && (
        <div className="agent-confirm-chip" data-testid="agent-confirm-app">
          Starts <code>{app.path}</code> —{" "}
          {app.signer ? <>signed by {app.signer}</> : "no signature found"}
        </div>
      )}
      {app?.state === "refused" && (
        <div className="agent-risk-warning" data-testid="agent-confirm-app">
          This app will not start: {app.message}
        </div>
      )}
      {toolName === "agent_undo" && (
        <div className="agent-confirm-chip danger" data-testid="agent-confirm-undo">
          {undoTarget ? (
            <>
              ⚠ <Revealed text={describeUndo(undoTarget)} /> — cannot be redone.
              Only this change is undone: if a newer one is recorded before you
              answer, nothing is.
            </>
          ) : (
            <>
              ⚠ Undo the most recent agent file change (a write, edit, move, copy
              or delete; may delete a file the change created) — cannot be redone
            </>
          )}
        </div>
      )}
      {page != null && (
        <div className="agent-confirm-note" data-testid="agent-confirm-page">
          {toolName === "browser_fill" ? "Types into" : "Clicks on"} the page open in
          the agent&apos;s browser:{" "}
          <code>
            <Revealed text={page} />
          </code>
        </div>
      )}
      {egress && page != null && (
        <div className="agent-risk-warning" data-testid="agent-confirm-egress">
          The page belongs to {egress.host} and can send what is typed or clicked to
          that site. The task has already read files, results, answers or other
          content, which the text may repeat.
        </div>
      )}
      {egress && page == null && (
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
            disabled={!armed}
            onChange={choose(setAllowHost)}
          />
          Allow {egress.host} for this run
        </label>
      )}
      {routine && (
        <label className="agent-confirm-remember">
          <input
            type="checkbox"
            checked={rememberPrefix}
            disabled={!armed}
            onChange={choose(setRememberPrefix)}
          />
          Also approve <code>{routine}</code> this session (that exact command
          form only)
        </label>
      )}
      {/* Per-run trust: normal-risk calls only; irreversible actions,
          programs and scripts, screen captures and new sites still ask. */}
      {risk === "normal" && runChoices && (
        <label className="agent-confirm-remember" data-testid="agent-confirm-trust-run">
          <input
            type="checkbox"
            checked={trustRun}
            disabled={!armed}
            onChange={choose(setTrustRun)}
          />
          Allow remaining routine actions for this task (this run only; deletes,
          programs and scripts, screen captures and new sites still ask)
        </label>
      )}
    </ConfirmDialog>
  );
}
