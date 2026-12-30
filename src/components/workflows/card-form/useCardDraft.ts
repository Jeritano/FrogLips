import { useCallback, useEffect, useState } from "react";
import type { WorkspaceStatus } from "../../../lib/tauri-api";
import type { WorkflowCard, WorkflowNodeConfig } from "../../../types";
import { approvedHere } from "../CardSafety";
import { findModelBackend } from "./models";
import type { useInstalledModels } from "./useInstalledModels";

/** Changes one field of the card. */
export type SetField = <K extends keyof WorkflowCard>(
  key: K,
  value: WorkflowCard[K],
) => void;

/** The card as it is being edited, and the ways to change it. */
export function useCardDraft(
  card: WorkflowCard,
  { models, modelsState }: ReturnType<typeof useInstalledModels>,
  workspace: WorkspaceStatus | undefined,
) {
  const [draft, setDraft] = useState<WorkflowCard>(card);

  // Re-seed the draft only when the form opens on a DIFFERENT card. Without
  // this guard, the parent re-emitting the same `card` (a new object identity
  // after any sibling state change) wipes in-flight edits the user has typed
  // into the form. Comparing by id is enough: the form is keyed to one card.
  useEffect(() => {
    setDraft((d) => (d.id === card.id ? d : card));
  }, [card]);

  // Once the installed-models list lands, if the draft has a model pinned but
  // no backend (older cards), look up the model's backend and copy it onto the
  // draft. Without this, opening + saving such a card keeps `backend=null`,
  // which forces the runner to fall back to the default backend at run time —
  // fine for Ollama, broken for MLX.
  useEffect(() => {
    if (modelsState !== "ok") return;
    if (!draft.model || draft.backend) return;
    const inferred = findModelBackend(models, draft.model);
    if (inferred) {
      setDraft((d) =>
        d.model && !d.backend ? { ...d, backend: inferred } : d,
      );
    }
  }, [modelsState, models, draft.model, draft.backend]);

  const patch = useCallback(
    (p: Partial<WorkflowCard>) => setDraft((d) => ({ ...d, ...p })),
    [],
  );
  const set: SetField = useCallback(
    (key, value) => setDraft((d) => ({ ...d, [key]: value })),
    [],
  );

  // Merge into the (possibly null) nodeConfig, so the settings every node type
  // has survive alongside those of its own type.
  const patchConfig = useCallback(
    (p: Partial<WorkflowNodeConfig>) =>
      setDraft((d) => ({
        ...d,
        nodeConfig: { ...(d.nodeConfig ?? {}), ...p },
      })),
    [],
  );

  // The tool grid and the schedule picker are the heaviest parts of the form.
  // Callbacks that stay the same let their `memo` wrappers skip re-render while
  // the user types in another field.
  const setTools = useCallback((next: string[]) => set("tools", next), [set]);
  const toggleTool = useCallback((tool: string) => {
    setDraft((d) => ({
      ...d,
      tools: d.tools.includes(tool)
        ? d.tools.filter((t) => t !== tool)
        : [...d.tools, tool],
    }));
  }, []);
  // Setting a schedule, like turning on auto-approve, approves the card for the
  // folder that is open now.
  const setSchedule = useCallback(
    (s: string | null) =>
      setDraft((d) => {
        if ((d.schedule ?? null) === s) return d;
        const next = { ...d, schedule: s };
        return s ? approvedHere(next, workspace) : next;
      }),
    [workspace],
  );
  const setUnattended = (on: boolean) =>
    setDraft((d) => {
      const next = { ...d, unattended: on };
      return on ? approvedHere(next, workspace) : next;
    });

  return {
    draft,
    set,
    patch,
    patchConfig,
    setTools,
    toggleTool,
    setSchedule,
    setUnattended,
  };
}
