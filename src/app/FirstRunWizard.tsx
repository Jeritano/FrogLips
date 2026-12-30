import { lazy, Suspense } from "react";
import { logDiag } from "../lib/diagnostics";
import { api } from "../lib/tauri-api";

// Returning users never see it, so it is not part of the first chunk.
const SetupWizard = lazy(() =>
  import("../components/SetupWizard").then((m) => ({ default: m.SetupWizard })),
);

/** The setup wizard, and what follows when it is finished or skipped. */
export function FirstRunWizard({
  onClose,
  onShowChat,
}: {
  onClose: () => void;
  onShowChat: () => void;
}) {
  return (
    <Suspense fallback={null}>
      <SetupWizard
        onDone={async ({ samplePrompt, backend }) => {
          // Skipping counts as done too: the user opted out, so the next launch
          // must not ask again.
          try {
            await api.setupCompleteSet(true);
          } catch (err) {
            logDiag({
              level: "warn",
              source: "app",
              message:
                "setupCompleteSet(true) failed — wizard will reopen on next launch",
              detail: err,
            });
          }
          onClose();
          if (samplePrompt) {
            // The composer is on the Chat page.
            onShowChat();
            // The sample prompts need tools ("what's in my directory"). Where
            // the backend can run them, agent mode is armed as well: ChatWindow
            // switches it on once the server is ready, and asks for a folder if
            // none is set.
            const agentCapable = backend === "ollama" || backend === "mlx";
            // After the wizard has unmounted, when the composer listens.
            setTimeout(() => {
              window.dispatchEvent(
                new CustomEvent("chat-input:prefill", {
                  detail: { text: samplePrompt },
                }),
              );
              if (agentCapable) {
                window.dispatchEvent(
                  new CustomEvent("chat-window:agent-first-run"),
                );
              }
            }, 0);
          }
        }}
      />
    </Suspense>
  );
}
