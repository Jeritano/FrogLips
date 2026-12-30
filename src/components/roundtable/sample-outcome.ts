import { api } from "../../lib/tauri-api";
import { logDiag } from "../../lib/diagnostics";
import type { MemoryMode } from "../../lib/roundtable/types";
import { SEAT_COLORS } from "./seats";

const SEEDED_KEY = "froglips.demoTableSeeded";
const TOPIC = "Can small local models replace cloud APIs for daily work?";

const said = (
  i: number,
  seatId: string,
  speaker: string,
  color: string,
  round: number,
  text: string,
) => ({
  id: `demo-${i}`,
  seatId,
  speaker,
  color,
  text,
  status: "done" as const,
  round,
  kind: "seat" as const,
});

const TURNS = [
  said(
    1,
    "s-opt",
    "The Optimist",
    SEAT_COLORS[0],
    0,
    "For 80% of daily work — summarize, draft, rename, triage — a 3B on this Mac answers in under a second, offline, for free. The cloud is paying rent for capability you rarely need.",
  ),
  said(
    2,
    "s-skep",
    "The Skeptic",
    SEAT_COLORS[1],
    0,
    "Until the 20% shows up: a gnarly refactor, a long legal doc, anything multi-step. Small models drop the thread. The question isn't *can* they answer — it's whether you can trust the answer without checking it.",
  ),
  said(
    3,
    "s-opt",
    "The Optimist",
    SEAT_COLORS[0],
    1,
    "That's what orchestration is for. Run the 3B three times and majority-vote, or have a critic pass review the draft. Scaffolding buys back most of the gap — and it's exactly what Flows automates.",
  ),
  said(
    4,
    "s-skep",
    "The Skeptic",
    SEAT_COLORS[1],
    1,
    "Fair — mixture-of-agents on small models genuinely surprises me. I'll concede daily-driver status if the router is smart enough to escalate the hard 20% to a bigger model without me noticing.",
  ),
  said(
    5,
    "s-opt",
    "The Optimist",
    SEAT_COLORS[0],
    2,
    "Then we agree: local-first, escalate-rarely. The default should live on your machine; the cloud should be the exception you opt into — not the tollbooth you start at.",
  ),
];

/**
 * Stores one finished sample outcome, once and only while there are no real
 * ones, so a first-time user sees what a finished debate looks like. Resolves
 * to whether it did.
 */
export async function storeSampleOutcome(): Promise<boolean> {
  if (localStorage.getItem(SEEDED_KEY)) return false;
  try {
    const existing = await api.roundtableRunList(null);
    if (existing.length > 0) {
      localStorage.setItem(SEEDED_KEY, "1");
      return false;
    }
    const payload = {
      v: 1,
      editor: {
        seats: [],
        topic: TOPIC,
        memoryMode: "full" as MemoryMode,
        maxRounds: 3,
        maxUsd: 0,
      },
      run: {
        config: null,
        turns: TURNS,
        totals: {
          turns: TURNS.length,
          tokensIn: 0,
          tokensOut: 0,
          usd: 0,
          usdPartial: false,
        },
        endReason: null,
        completedAt: 1, // clearly not the time of a real run
      },
    };
    await api.roundtableRunSave(
      null,
      "Sample — two models debate local vs cloud (delete me)",
      TOPIC,
      TURNS.length,
      JSON.stringify(payload),
    );
    localStorage.setItem(SEEDED_KEY, "1");
    return true;
  } catch (e) {
    logDiag({
      level: "info",
      source: "roundtable",
      message: "demo outcome seed skipped",
      detail: e,
    });
    return false;
  }
}
