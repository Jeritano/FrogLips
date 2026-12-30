import { useEffect, useState } from "react";
import {
  prefetchVisionSupport,
  resolveVisionSupport,
} from "../../lib/model-capability-lookup";
import type { ServerStatus } from "../../types";

/** Whether the model can see pictures: guessed from its name until the running
 *  backend has said so itself. */
export function useVisionSupport(
  model: string | null | undefined,
  status: ServerStatus | null | undefined,
): boolean {
  // The answer is kept by the lookup; this only draws again once it is there.
  const [, setAnswers] = useState(0);
  useEffect(() => {
    if (!model || !status?.running) return;
    let cancelled = false;
    void prefetchVisionSupport(model, status).then((v) => {
      if (!cancelled && v != null) setAnswers((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [model, status]);
  return resolveVisionSupport(model, status ?? null);
}
