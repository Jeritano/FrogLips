import type { Message } from "../../types";
import { ShownText } from "../ShownText";

/*
 * The agent keeps a list of tasks with its `update_plan` tool. The messages of
 * the chat already hold it, in the call and in the tool's answer.
 */

type PlanStatus = "pending" | "in_progress" | "done";
interface PlanStep {
  step: string;
  status: PlanStatus;
}

function coercePlan(raw: unknown): PlanStep[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PlanStep[] = [];
  for (const s of raw) {
    if (!s || typeof s !== "object" || Array.isArray(s)) continue;
    const rec = s as Record<string, unknown>;
    const step = typeof rec.step === "string" ? rec.step.trim() : "";
    if (!step) continue;
    const st = String(rec.status);
    const status: PlanStatus =
      st === "in_progress" || st === "done" ? st : "pending";
    out.push({ step, status });
  }
  return out.length ? out : null;
}

/** The agent's newest plan in the chat, or null. */
export function latestPlan(messages: Message[]): PlanStep[] | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    // The tool's answer, which holds the plan in its final form.
    if (m.role === "tool" && m.tool_name === "update_plan" && m.content) {
      try {
        const parsed = JSON.parse(m.content) as { plan?: unknown };
        const plan = coercePlan(parsed?.plan);
        if (plan) return plan;
      } catch {
        // Not readable: look further back.
      }
    }
    // The call itself, whose arguments may be an object or JSON text.
    if (m.role === "assistant" && m.tool_calls?.length) {
      for (let j = m.tool_calls.length - 1; j >= 0; j--) {
        const tc = m.tool_calls[j];
        if (tc.function?.name !== "update_plan") continue;
        const args = tc.function.arguments;
        let planRaw: unknown;
        if (typeof args === "string") {
          try {
            planRaw = (JSON.parse(args) as { plan?: unknown })?.plan;
          } catch {
            planRaw = undefined;
          }
        } else if (args && typeof args === "object") {
          planRaw = (args as { plan?: unknown }).plan;
        }
        const plan = coercePlan(planRaw);
        if (plan) return plan;
      }
    }
  }
  return null;
}

/** The agent's plan as a checklist that stays in view. */
export function PlanChecklist({ plan }: { plan: PlanStep[] }) {
  const done = plan.filter((s) => s.status === "done").length;
  return (
    <div className="plan-checklist" data-testid="plan-checklist">
      <div className="plan-checklist-head">
        <span className="plan-checklist-title">Plan</span>
        <span className="plan-checklist-count">
          {done}/{plan.length}
        </span>
      </div>
      <ul className="plan-steps">
        {plan.map((s, i) => (
          <li key={i} className={`plan-step ${s.status}`}>
            <span className="plan-step-mark" aria-hidden="true">
              {s.status === "done"
                ? "✓"
                : s.status === "in_progress"
                  ? "◐"
                  : "○"}
            </span>
            <span className="plan-step-text">
              <ShownText text={s.step} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
