import { useEffect, useRef, useState } from "react";
import { useEvent } from "../../hooks/useEvent";
import { api } from "../../lib/tauri-api";
import type { ServerStatus } from "../../types";

/**
 * Whether the active model can run the agent, which needs tool calls: Ollama,
 * MLX and custom backends yes (a custom model that ignores tools just answers
 * in text), the native backend no. For OpenRouter its model list says so; it
 * is fetched once per model, and until it is there the answer is no.
 */
function useAgentAvailable(status: ServerStatus | null): boolean {
  const [toolsByModel, setToolsByModel] = useState<Record<string, boolean>>({});
  // Read through a ref: an answer must not run the effect again.
  const toolsByModelRef = useRef(toolsByModel);
  toolsByModelRef.current = toolsByModel;
  useEffect(() => {
    if (status?.backend !== "openrouter") return;
    const model = status.model;
    if (!model || model in toolsByModelRef.current) return;
    let cancelled = false;
    void api
      .openrouterListModels()
      .then((models) => {
        if (cancelled) return;
        const hit = models.find((m) => m.id === model);
        // A model the list does not know is taken to have tools: the user
        // chose it. One it marks as without tools stays off.
        setToolsByModel((prev) => ({
          ...prev,
          [model]: hit ? hit.tools : true,
        }));
      })
      .catch(() => {
        // Offline or no key: let the user try rather than block agent mode on
        // a lookup.
        if (!cancelled) setToolsByModel((prev) => ({ ...prev, [model]: true }));
      });
    return () => {
      cancelled = true;
    };
  }, [status?.backend, status?.model]);

  return (
    status?.backend === "ollama" ||
    status?.backend === "mlx" ||
    status?.backend === "custom" ||
    (status?.backend === "openrouter" &&
      !!status.model &&
      toolsByModel[status.model] === true)
  );
}

/**
 * Agent mode, remembered between starts. It is off while the active model
 * cannot use tools, so a send never silently becomes a plain reply, and back
 * on with the next model that can: only the button and the setup wizard's
 * handoff change what is remembered.
 *
 * `onFirstRun` is called once that handoff has switched it on.
 */
export function useAgentMode(
  status: ServerStatus | null,
  onFirstRun: () => void,
) {
  const agentAvailable = useAgentAvailable(status);
  const [agentMode, setAgentMode] = useState<boolean>(
    () => localStorage.getItem("chat.agentMode") === "1",
  );
  useEffect(() => {
    if (!agentAvailable) {
      if (agentMode) setAgentMode(false);
    } else if (!agentMode && localStorage.getItem("chat.agentMode") === "1") {
      setAgentMode(true);
    }
  }, [agentAvailable, agentMode]);

  // The wizard's sample prompts need tools; in plain chat the model would make
  // up a directory listing as its first answer ever. The model may still be
  // loading when the wizard's event arrives, so agent mode waits for it.
  const [firstRunArmed, setFirstRunArmed] = useState(false);
  useEffect(() => {
    const arm = () => setFirstRunArmed(true);
    window.addEventListener("chat-window:agent-first-run", arm);
    return () => window.removeEventListener("chat-window:agent-first-run", arm);
  }, []);
  const startFirstRun = useEvent(onFirstRun);
  useEffect(() => {
    if (!firstRunArmed || !agentAvailable) return;
    setFirstRunArmed(false);
    localStorage.setItem("chat.agentMode", "1");
    setAgentMode(true);
    startFirstRun();
  }, [firstRunArmed, agentAvailable, startFirstRun]);

  const toggleAgentMode = () =>
    setAgentMode((v) => {
      const next = !v;
      localStorage.setItem("chat.agentMode", next ? "1" : "0");
      return next;
    });
  return { agentAvailable, agentMode, toggleAgentMode };
}
