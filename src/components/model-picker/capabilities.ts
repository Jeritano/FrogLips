import { useEffect, useState } from "react";
import {
  classifyToolFitness,
  formatContextTokens,
} from "../../lib/model-capabilities";
import {
  prefetchVisionSupport,
  resolveVisionSupport,
} from "../../lib/model-capability-lookup";
import {
  prefetchContextLength,
  reportedContextTokens,
} from "../../lib/model-context-lookup";
import type { AllModels, CustomBackend, ServerStatus } from "../../types";

/** What each model's own backend says about it, shown in the list and beside
 *  the picked model. A window size nobody reported is left out. */
export function capabilitiesOf(backend: string, id: string, name = id) {
  return {
    tool: classifyToolFitness(name),
    vision: resolveVisionSupport(id, { backend } as ServerStatus),
    ctx: formatContextTokens(reportedContextTokens(id, backend) ?? 0),
  };
}

export type Capabilities = ReturnType<typeof capabilitiesOf>;

/** The same as plain text: an `<option>` can hold nothing else. */
export function optionCapabilitySuffix(backend: string, id: string): string {
  const { ctx, vision, tool } = capabilitiesOf(backend, id);
  const parts = [ctx, vision && "vision", tool === "weak" && "weak tools"];
  return parts.map((p) => (p ? ` · ${p}` : "")).join("");
}

/**
 * Asks each backend about its models, then draws the caller again so
 * `capabilitiesOf` has the answers. A custom server is asked only about the
 * model that is picked.
 */
export function useCapabilityAnswers(
  models: AllModels,
  pickedServer: CustomBackend | null,
) {
  const [, setCapsRead] = useState(0);
  useEffect(() => {
    let gone = false;
    const ask = async (model: string, backend: string) => {
      const about = { backend } as ServerStatus;
      await prefetchContextLength(model, about);
      await prefetchVisionSupport(model, about);
    };
    void Promise.all([
      ...[...models.ollama, ...models.mlx, ...(models.native ?? [])].map((m) =>
        ask(m.id, m.backend),
      ),
      ...(pickedServer ? [ask(pickedServer.id, "custom")] : []),
    ]).then(() => {
      if (!gone) setCapsRead((n) => n + 1);
    });
    return () => {
      gone = true;
    };
  }, [models, pickedServer]);
}
