import type { AuditApproval, AuditOutcome, Message, ToolCall } from "../../../types";
import { recordAuditSafe } from "../dispatch";
import { heldRefFor } from "../held-answers";
import { makeTmpKey } from "../runner-helpers";
import type { AgentRunOptions } from "../types";

export const ASK_USER_TOOL = "ask_user";

/** Hold every sensitive `ask_user` answer in `msgs`; their references. */
export function holdRunAnswers(msgs: readonly Message[]): string[] {
  const held: string[] = [];
  for (const m of msgs) {
    if (m.role !== "tool" || m.tool_name !== ASK_USER_TOOL) continue;
    const ref = heldRefFor(m.tool_call_id ?? "", m.content ?? "");
    if (ref) held.push(ref);
  }
  return held;
}

/**
 * Enforce the OpenAI tool-call/result pairing invariant on a message array:
 * every assistant `tool_calls` id must have a matching `role:"tool"` result.
 * Drops any assistant `tool_calls` turn that isn't fully paired (keeping its
 * text as a plain assistant message so context isn't lost) and any orphan tool
 * result whose call was dropped/absent. A healthy history is returned
 * unchanged.
 */
export function stripUnpairedToolCalls(messages: Message[]): Message[] {
  const resultIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "tool" && m.tool_call_id) resultIds.add(m.tool_call_id);
  }
  const keptCallIds = new Set<string>();
  const out: Message[] = [];
  for (const m of messages) {
    if (m.role === "assistant" && m.tool_calls?.length) {
      const ids = m.tool_calls.map((tc) => tc.id);
      if (ids.every((id) => resultIds.has(id))) {
        ids.forEach((id) => keptCallIds.add(id));
        out.push(m);
      } else if (m.content && m.content.trim()) {
        // Keep any assistant prose, drop the unpaired tool_calls.
        out.push({ ...m, tool_calls: undefined });
      }
      // else: pure orphan tool_calls turn → drop entirely.
    } else if (m.role === "tool") {
      if (m.tool_call_id && keptCallIds.has(m.tool_call_id)) out.push(m);
      // else: orphan result whose call was dropped/absent → drop.
    } else {
      out.push(m);
    }
  }
  return out;
}

/** What the audit row of a tool call says besides its result. */
export interface CallRecord {
  /** Who allowed the call, or "denied". */
  approval: AuditApproval;
  outcome: AuditOutcome;
  errorKind?: string | null;
  /** Arguments as recorded (default `{}`). */
  args?: Record<string, unknown>;
  /** How long the tool ran; 0 for a call that did not. */
  durationMs?: number;
}

/**
 * The run's messages. They are only ever added to. `publish` hands the
 * display a fresh copy of the array, so a pass that adds several messages
 * publishes once at its end.
 */
export class Transcript {
  constructor(
    readonly messages: Message[],
    /** Messages that were already in the chat when the run began. */
    readonly earlier: ReadonlySet<Message>,
    private readonly opts: Pick<
      AgentRunOptions,
      "conversationId" | "workflowRunId" | "onUpdate"
    >,
  ) {}

  add(role: Message["role"], content: string, extra: Partial<Message> = {}): void {
    this.messages.push({
      _tmpKey: makeTmpKey(),
      conversation_id: this.opts.conversationId,
      role,
      content,
      ...extra,
    });
  }

  publish(): void {
    this.opts.onUpdate([...this.messages]);
  }

  /** Answer the call `tc` with `body` and write its audit row. Every call the
   *  model makes ends here, run or refused. */
  addToolResult(tc: ToolCall, body: string, record: CallRecord): void {
    const toolName = tc.function?.name ?? "";
    this.add("tool", body, { tool_call_id: tc.id, tool_name: toolName });
    // Held before the audit row is written, which masks every held answer.
    holdRunAnswers(this.messages);
    recordAuditSafe({
      toolName,
      args: record.args ?? {},
      resultBody: body,
      durationMs: record.durationMs ?? 0,
      approval: record.approval,
      outcome: record.outcome,
      errorKind: record.errorKind ?? null,
      conversationId: this.opts.conversationId,
      workflowRunId: this.opts.workflowRunId ?? null,
    });
  }
}
