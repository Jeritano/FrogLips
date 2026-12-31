import type { ToolCall } from "../../../types";
import { api } from "../../tauri-api";
import {
  fileSizedBlocks,
  leavesFileUnwritten,
  pastedNewFile,
  requestedNewFile,
} from "../../unsaved-code";
import { looksLikeActionPreamble } from "../runner-helpers";
import { REGISTRY_BY_NAME } from "../tool-registry";
import { stripRoleFraming } from "../untrusted-fence";
import type { ModelReply } from "./ask-model";
import { endWithNotice, type AgentRun, type TurnEnd } from "./run";
import { takeSteering } from "./steering";

/** How often a model that only says what it will do ("let me fix X:") is told
 *  to do it before its text is taken as the answer. */
const MAX_NARRATION_NUDGES = 2;
/** How many times in a row a run asks again after an empty reply, or one cut
 *  off at the length limit before it said or did anything. Both usually mean a
 *  tool call the backend dropped: malformed JSON, or cut off halfway. */
const MAX_EMPTY_REPLY_RETRIES = 2;
/** A reply cut off at the limit has already taken a minute or more. */
const MAX_CUT_REPLY_RETRIES = 1;
/** Tries, in a row, to get a tool call the model's server can read. */
const MAX_UNREADABLE_CALL_RETRIES = 3;

/** What this file remembers between replies; nothing else writes it. */
export interface ReplyState {
  narrationNudges: number;
  /** In a row. */
  emptyReplies: number;
  /** In a row. */
  unreadableCalls: number;
  /** The model has called a tool that is not known to be read-only. If that
   *  was denied or failed, a reminder to write the file would argue with the
   *  user. */
  triedToAct: boolean;
  /** The next reply is asked for as a plain code block, with no tools offered. */
  codeBlockOnly: boolean;
  /** The file written from a pasted reply, once that has been started. */
  writingForModel: string | null;
}

export const noRepliesYet = (): ReplyState => ({
  narrationNudges: 0,
  emptyReplies: 0,
  unreadableCalls: 0,
  triedToAct: false,
  codeBlockOnly: false,
  writingForModel: null,
});

/**
 * Decide what a reply means: tool calls to run, the answer that ends the run,
 * or a reply to ask for again. `turn` counts from 1.
 */
export async function readReply(
  run: AgentRun,
  reply: ModelReply,
  turn: number,
): Promise<{ calls: ToolCall[] } | TurnEnd> {
  const { opts, metrics, replies } = run;
  const wanted = opts.requestText ?? "";
  const said = reply.text.trim() !== "";
  replies.codeBlockOnly = false;

  if (reply.unreadableCall) {
    return askForReadableCall(run, reply.text, reply.unreadableCall);
  }
  replies.unreadableCalls = 0;

  let calls = reply.calls;
  // In a chat the app may write the one new file a person asked for when the
  // model does not get the call right.
  const mayWriteForModel =
    run.isChat && !replies.triedToAct && run.access.permits("write_file");
  let fileInTheWay = false;
  if (mayWriteForModel && calls.length === 0 && !reply.truncated) {
    // The reply holds the whole file: make the call for the model. It goes
    // through the same permission, approval and undo steps as the model's own,
    // and never replaces a file that already exists.
    const file = pastedNewFile(reply.text, wanted);
    const isNew =
      file !== null &&
      (await api.agentFileExists(file.path).then(
        (r) => !r.exists,
        () => false,
      ));
    if (opts.signal.aborted) return { answer: null };
    fileInTheWay = file !== null && !isNew;
    if (file && isNew) {
      replies.writingForModel = file.path;
      calls = [
        {
          id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
          type: "function",
          function: { name: "write_file", arguments: { ...file } },
        },
      ];
    }
  }

  // The pasted file is written and the model has nothing to add.
  if (
    replies.writingForModel !== null &&
    metrics.mayHaveWritten &&
    calls.length === 0 &&
    !said
  ) {
    const end = await conclude(run, `Wrote ${replies.writingForModel}.`, turn);
    if (end === "next turn") replies.writingForModel = null;
    return end;
  }

  if (calls.length === 0 && !said) {
    const end = askAfterEmptyReply(run, reply.truncated, mayWriteForModel);
    if (end) return end;
  } else {
    replies.emptyReplies = 0;
    replies.triedToAct ||= calls.some(
      (tc) => REGISTRY_BY_NAME.get(tc.function?.name ?? "")?.sideEffect !== "read",
    );
  }
  if (calls.length > 0) return { calls };

  // Pasted or described instead of written: the user asked for a file, but
  // nothing was called. Chat runs only; a Flow card's code is often its answer.
  if (
    run.isChat &&
    run.canWriteFile &&
    !replies.triedToAct &&
    replies.narrationNudges < MAX_NARRATION_NUDGES &&
    leavesFileUnwritten(reply.text, wanted)
  ) {
    return askForTheFile(run, reply.text, mayWriteForModel && !fileInTheWay);
  }

  // Only an announcement ("I'll work on Y:") and no call. A chat full of such
  // turns makes some models write another one, so it is not taken as the
  // answer. A model known to be weak at calling tools may stop to announce
  // after real calls too; any other one has then finished its work.
  if (
    run.canWriteFile &&
    !run.approvals.refusedByPerson &&
    (run.fitness === "weak" || metrics.toolCalls === 0) &&
    replies.narrationNudges < MAX_NARRATION_NUDGES &&
    looksLikeActionPreamble(reply.text)
  ) {
    replies.narrationNudges++;
    run.transcript.add("assistant", reply.text);
    return askAgain(
      run,
      "[agent-loop] You described what you intend to do but issued NO tool call, so nothing happened. " +
        "In agent mode, describing an action does NOT perform it — you MUST call the tool. " +
        "On THIS turn, call the actual tool to make the change (edit_file / write_file / apply_patch / multi_edit / read_file / run_shell) — no preamble, no “let me”, just the tool call. " +
        "If you are genuinely finished and nothing remains to change, reply with a final summary that does NOT promise further edits.",
    );
  }

  return conclude(run, reply.text, turn, reply.truncated);
}

/** The model is done. In a project with tests, they run first. */
async function conclude(
  run: AgentRun,
  answer: string,
  turn: number,
  cut = false,
): Promise<{ calls: ToolCall[] } | TurnEnd> {
  const test = cut ? null : await run.tests.callBeforeEnd(run, turn);
  if (run.opts.signal.aborted) return { answer: null };
  if (test) return { calls: [test] };
  return finish(run, answer + run.tests.closingNotice, turn, cut);
}

/** Tell the model something and send the next request. */
function askAgain(run: AgentRun, note: string): TurnEnd {
  run.transcript.add("system", note);
  run.transcript.publish();
  run.opts.onStatusChange("thinking");
  return "next turn";
}

/** `answer` ends the run, unless the user sent something while it was being
 *  written: that still gets its turn, if there is one left. */
function finish(run: AgentRun, answer: string, turn: number, cut = false): TurnEnd {
  run.transcript.add("assistant", answer);
  const goesOn = turn < run.maxTurns && takeSteering(run, answer);
  run.transcript.publish();
  if (goesOn) {
    run.opts.onStatusChange("thinking");
    return "next turn";
  }
  if (cut) run.opts.onReplyCut?.();
  run.opts.onStatusChange("done");
  return { answer };
}

/** The model's server could not read the tool call it wrote. Nothing ran, so
 *  say what was wrong and let it try again. */
function askForReadableCall(run: AgentRun, text: string, problem: string): TurnEnd {
  const { replies } = run;
  if (++replies.unreadableCalls > MAX_UNREADABLE_CALL_RETRIES) {
    throw new Error(
      `The model wrote ${replies.unreadableCalls} tool calls in a row that could not be read (${problem.slice(0, 200)})`,
    );
  }
  run.metrics.retries++;
  if (text.trim()) run.transcript.add("assistant", text);
  return askAgain(
    run,
    `[agent-loop] Your last tool call could not be read, so nothing happened: ${stripRoleFraming(problem.slice(0, 200))}. ` +
      "Make the call again with every argument complete. To write files, call write_file once per file; " +
      "write a long file in parts (write_file for the first part, then edit_file to add the rest).",
  );
}

/** Ask again after an empty reply, a limited number of times. Then a chat says
 *  so; null = other callers get the empty result they already handle. */
function askAfterEmptyReply(
  run: AgentRun,
  truncated: boolean,
  mayWriteForModel: boolean,
): TurnEnd | null {
  const { metrics, replies } = run;
  replies.emptyReplies++;
  const retries = truncated ? MAX_CUT_REPLY_RETRIES : MAX_EMPTY_REPLY_RETRIES;
  if (replies.emptyReplies <= retries) {
    metrics.retries++;
    // A small model that got the call's format wrong tends to do so again, so
    // the last try asks for the file as plain text.
    const newFile =
      mayWriteForModel && replies.emptyReplies === retries
        ? requestedNewFile(run.opts.requestText ?? "")
        : null;
    replies.codeBlockOnly = newFile !== null;
    return askAgain(
      run,
      newFile
        ? "[agent-loop] Your reply was empty, so nothing happened. Do not call a tool this time. " +
            `Reply with the complete contents of ${newFile} in ONE code block and nothing else.`
        : truncated
          ? "[agent-loop] Your reply hit the length limit before it was complete, so nothing happened. " +
            "Keep it shorter: call the tool straight away, and write a long file in parts " +
            "(write_file for the first part, then edit_file to add the rest)."
          : "[agent-loop] Your reply was empty, so nothing happened. " +
            "If you meant to call a tool, call it again now with valid JSON arguments. " +
            "Otherwise answer in plain text.",
    );
  }
  if (!run.isChat) return null;
  return endWithNotice(
    run,
    (truncated
      ? "[The model ran to its length limit without finishing a reply, so the run stopped. "
      : `[The model sent ${replies.emptyReplies} empty replies in a row, so the run stopped. `) +
      (metrics.mayHaveWritten
        ? "What its earlier steps did is kept. "
        : "No file was written. ") +
      (truncated
        ? "Send your message again, ask for a smaller piece, or raise Max tokens in this chat's parameters.]"
        : "Send your message again, or try a model that is better at using tools.]"),
  );
}

/** Ask for the file as a call. Models that cannot make the call write it out
 *  in some form of their own; for one new file, the plain contents are enough. */
function askForTheFile(run: AgentRun, text: string, plainWillDo: boolean): TurnEnd {
  const { replies } = run;
  replies.narrationNudges++;
  const newFile = plainWillDo ? requestedNewFile(run.opts.requestText ?? "") : null;
  replies.codeBlockOnly = newFile !== null;
  run.transcript.add("assistant", text);
  return askAgain(
    run,
    newFile
      ? "[agent-loop] NO file was written. Do not call a tool this time. " +
          `Reply with the complete contents of ${newFile} in ONE code block and nothing else.`
      : (fileSizedBlocks(text).length > 0
          ? "[agent-loop] You pasted the code into your reply, so NO file was written. "
          : "[agent-loop] You only talked about the file, so NO file was written. ") +
          "Call write_file now with `path` and the full file text in `content`. " +
          "Do not put the code in your reply.",
  );
}
