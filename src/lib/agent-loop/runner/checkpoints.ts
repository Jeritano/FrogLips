import type { Message, ToolCall } from "../../../types";
import type { CheckpointTurn } from "../../tauri-api";
import {
  heldMasker,
  heldRefFor,
  maskSensitiveAnswer,
  restoreHeldAnswer,
  restoreHeldText,
  restoreHeldValue,
} from "../held-answers";
import { makeTmpKey } from "../runner-helpers";
import type { AgentRunOptions } from "../types";
import { ASK_USER_TOOL, holdRunAnswers, type Transcript } from "./transcript";

/**
 * Map the runner's in-memory message array to durable checkpoint turns.
 * System and user turns are excluded — only the agent's own assistant +
 * tool-result turns form the run's recoverable state. `turn_index` is the
 * position within the EMITTED turn sequence (stable across re-checkpoints of the
 * same run, since the runner only ever appends to `msgs`). Assistant turns that
 * carried tool_calls preserve them by JSON-encoding the structured calls into
 * `content` so a resumed run can reconstruct the turn; their human-readable
 * prelude is kept too. An `ask_user` answer that looks like a password, key or
 * code is stored masked (see {@link maskSensitiveAnswer}).
 * Exported for tests.
 */
export function checkpointTurnsFrom(
  msgs: Message[],
  /** Rows that were already in the chat when the run began. */
  earlier: ReadonlySet<Message> = new Set(),
): CheckpointTurn[] {
  const turns: CheckpointTurn[] = [];
  let turnIndex = 0;
  // A sensitive answer is also hidden where a later call or result repeats it.
  const held = holdRunAnswers(msgs);
  const masker = held.length > 0 ? heldMasker(held) : null;
  const mask = (t: string) => (masker ? masker.text(t) : t);
  for (const m of msgs) {
    if (m.role !== "assistant" && m.role !== "tool") continue;
    if (earlier.has(m)) continue;
    let content = mask(m.content ?? "");
    if (
      m.role === "tool" &&
      m.tool_name === ASK_USER_TOOL &&
      heldRefFor(m.tool_call_id ?? "", m.content ?? "") !== null
    ) {
      content = maskSensitiveAnswer(m.tool_call_id ?? "", m.content ?? "");
    }
    if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
      // The structured calls go in beside the prelude, so nothing is lost. The
      // normal view never sees these rows (list_messages leaves out every row
      // with a run_id).
      content = JSON.stringify({
        content: mask(m.content ?? ""),
        tool_calls: masker ? masker.value(m.tool_calls) : m.tool_calls,
      });
    }
    turns.push({
      turn_index: turnIndex++,
      role: m.role,
      content,
      tool_call_id: m.tool_call_id ?? null,
      tool_name: m.tool_name ?? null,
      model: m.model ?? null,
    });
  }
  return turns;
}

/**
 * RESUME: inverse of {@link checkpointTurnsFrom}. Rehydrate the durable
 * checkpoint shadow turns back into runner `Message`s so an interrupted long run
 * can continue from where it left off. Only assistant + tool turns are stored
 * (system/user came from the live history), so that's all we reconstruct.
 *
 * An assistant turn that carried tool_calls was stored as a JSON
 * `{ content, tool_calls }` envelope — decode it back into a real `tool_calls`
 * array. A plain assistant/tool turn passes through. Past tool calls are
 * reconstructed as HISTORY only — they are NEVER re-executed.
 *
 * Defensive: a turn whose envelope fails to parse falls back to treating
 * `content` as opaque text, so a corrupt shadow row degrades to a readable
 * assistant message rather than crashing the resume. The returned array is
 * passed through `stripUnpairedToolCalls` by the caller so any half-written
 * tool-call/result pair (the interruption point) can't 400 the first request.
 */
export function rehydrateCheckpointTurns(
  turns: CheckpointTurn[],
  conversationId: number,
): Message[] {
  const out: Message[] = [];
  // Turns are persisted ordered by turn_index, but never trust the caller's
  // order — sort defensively so a reordered IPC payload can't scramble the
  // tool-call/result pairing.
  const ordered = [...turns].sort((a, b) => a.turn_index - b.turn_index);
  for (const t of ordered) {
    if (t.role !== "assistant" && t.role !== "tool") continue;
    if (t.role === "assistant") {
      let content = t.content ?? "";
      let toolCalls: ToolCall[] | undefined;
      // An assistant-with-tool-calls turn is a JSON envelope; a plain assistant
      // turn is raw text. Probe cheaply (must start with `{`) before parsing.
      if (content.startsWith("{")) {
        try {
          const env = JSON.parse(content) as {
            content?: unknown;
            tool_calls?: unknown;
          };
          if (Array.isArray(env.tool_calls) && env.tool_calls.length > 0) {
            content = typeof env.content === "string" ? env.content : "";
            toolCalls = restoreHeldValue(env.tool_calls as ToolCall[]);
          }
        } catch {
          // Not an envelope (or corrupt) — keep the raw content as plain text.
        }
      }
      out.push({
        _tmpKey: makeTmpKey(),
        conversation_id: conversationId,
        role: "assistant",
        content: restoreHeldText(content),
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
        ...(t.model ? { model: t.model } : {}),
      });
    } else {
      const raw = t.content ?? "";
      out.push({
        _tmpKey: makeTmpKey(),
        conversation_id: conversationId,
        role: "tool",
        content:
          t.tool_name === ASK_USER_TOOL
            ? restoreHeldText(restoreHeldAnswer(t.tool_call_id ?? "", raw))
            : restoreHeldText(raw),
        ...(t.tool_call_id ? { tool_call_id: t.tool_call_id } : {}),
        ...(t.tool_name ? { tool_name: t.tool_name } : {}),
      });
    }
  }
  return out;
}

/**
 * RESUME: a single conservative system note inserted once when continuing from a
 * checkpoint. It tells the model the prior turns are ALREADY-DONE history — do
 * NOT re-run them — and to re-verify any write target before acting, since the
 * filesystem may have changed since the interruption (the runner deliberately
 * does NOT re-apply past tool calls; it surfaces the staleness risk instead).
 */
export const RESUME_REVALIDATION_NOTE =
  "[agent-loop] RESUMING an interrupted run. The assistant and tool turns above " +
  "already happened — treat them as completed history and DO NOT repeat them. " +
  "Time has passed since they ran, so any file, directory, or external state you " +
  "touched earlier may have changed. Before you edit or overwrite anything, " +
  "re-read the current state of that target first and confirm your earlier " +
  "assumptions still hold — do not act on stale results. Continue from where the " +
  "run left off toward the user's original request.";

// `onCheckpoint` serialises every turn so far and the native side rewrites all
// of them, so it is not called after each turn but once this many new turns or
// this much time have passed since the last save, whichever comes first.
const CHECKPOINT_MIN_TURNS = 4;
const CHECKPOINT_MIN_INTERVAL_MS = 4000;

/** Saves the run's turns, so an interrupted run can be resumed. */
export class Checkpoints {
  private savedTurns = 0;
  /** Counted from the start of the run, so its first turn is not saved at once. */
  private savedAt = performance.now();

  constructor(
    private readonly transcript: Transcript,
    private readonly onCheckpoint: AgentRunOptions["onCheckpoint"],
  ) {}

  /** How many turns a save would hold; far cheaper than making them. */
  private countTurns(): number {
    let n = 0;
    for (const m of this.transcript.messages)
      if (
        (m.role === "assistant" || m.role === "tool") &&
        !this.transcript.earlier.has(m)
      )
        n++;
    return n;
  }

  /** Save when there is enough new; `force` (the end of the run) when there is
   *  anything new. */
  flush(force: boolean): void {
    if (!this.onCheckpoint) return;
    const turnCount = this.countTurns();
    if (turnCount === this.savedTurns) return;
    if (!force) {
      const newTurns = turnCount - this.savedTurns;
      const elapsed = performance.now() - this.savedAt;
      if (newTurns < CHECKPOINT_MIN_TURNS && elapsed < CHECKPOINT_MIN_INTERVAL_MS)
        return;
    }
    this.onCheckpoint(
      checkpointTurnsFrom(this.transcript.messages, this.transcript.earlier),
    );
    this.savedTurns = turnCount;
    this.savedAt = performance.now();
  }
}
