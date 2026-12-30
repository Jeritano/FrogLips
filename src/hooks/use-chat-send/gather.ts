import {
  routeChatMessage,
  type ChatRoute,
  type RouteDecision,
} from "../../lib/chat-router";
import { logDiag } from "../../lib/diagnostics";
import { recall, retrieveRagContext } from "../../lib/memory-client";
import type { Memory, RagHit } from "../../types";
import type { CurrentSend } from "./types";

export type Excerpt = RagHit & { corpus: string };

/**
 * What a send needs before it can reach a model: recalled memories, the route
 * for this message and excerpts of the user's documents. All three wait on the
 * network or the disk while the user waits for the first word, so they run at
 * the same time. One that fails counts as "nothing found".
 */
export async function gatherForSend(
  send: CurrentSend,
  o: {
    withMemories: boolean;
    withDocuments: boolean;
    workspaceRoot: string | null;
    /** Empty = no routing. */
    routes: ChatRoute[];
    stickyRouteId: string | null;
  },
): Promise<{
  memories: Memory[];
  decision: RouteDecision | null;
  excerpts: Excerpt[];
}> {
  const { text, ctrl } = send;
  const memoriesP: Promise<Memory[]> = o.withMemories
    ? recall(
        text,
        5,
        { cwd: o.workspaceRoot, convId: send.conv.id },
        ctrl.signal,
      ).catch((err) => {
        logDiag({
          level: "warn",
          source: "memory-recall",
          message: "recall() threw — proceeding without recalled memories",
          detail: err,
        });
        return [];
      })
    : Promise.resolve([]);

  const decisionP: Promise<RouteDecision | null> =
    o.routes.length > 0
      ? routeChatMessage(text, o.routes, {
          status: send.status,
          stickyRouteId: o.stickyRouteId,
          signal: ctrl.signal,
        }).catch((e) => {
          logDiag({
            level: "warn",
            source: "chat-router",
            message: "routing failed; using active model",
            detail: e,
          });
          return null;
        })
      : Promise.resolve(null);

  const excerptsP: Promise<Excerpt[]> = o.withDocuments
    ? retrieveRagContext(text, 4).catch((err) => {
        logDiag({
          level: "warn",
          source: "rag-context",
          message: "retrieveRagContext threw — proceeding without RAG context",
          detail: err,
        });
        return [];
      })
    : Promise.resolve([]);

  const [memories, decision, excerpts] = await Promise.all([
    memoriesP,
    decisionP,
    excerptsP,
  ]);
  return { memories, decision, excerpts };
}
