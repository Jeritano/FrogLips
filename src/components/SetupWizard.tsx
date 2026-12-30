import { useRef, useState } from "react";
import { useModalA11y } from "../lib/use-modal-a11y";
import { BackendStep } from "./setup-wizard/BackendStep";
import { PromptStep } from "./setup-wizard/PromptStep";
import { StarterStep } from "./setup-wizard/StarterStep";
import { availableStarters } from "./setup-wizard/starters";
import { useBackendProbes } from "./setup-wizard/useBackendProbes";
import { useStarterDownload } from "./setup-wizard/useStarterDownload";
import { useThisMac } from "./setup-wizard/useThisMac";

/** What the wizard hands back to App on completion. */
export interface SetupWizardResult {
  /** Chosen sample prompt — prefilled in the composer, NOT auto-sent. */
  samplePrompt: string | null;
  /** Model downloaded in step 2 (null when the user skipped). */
  modelId: string | null;
  /** Backend of the downloaded model ("ollama" | "mlx" | "native"). */
  backend: string | null;
}

interface Props {
  /**
   * Called when the user finishes (or skips through) the wizard. The parent
   * is responsible for persisting `setup_complete=true` and unmounting. The
   * result says what was downloaded, so App can turn agent mode on for a
   * sample prompt that needs tools.
   */
  onDone: (result: SetupWizardResult) => void;
}

/**
 * First-run setup wizard, shown by App.
 *
 * Three steps:
 *  1. which backends (native / MLX / Ollama) are installed, and how to get
 *     the missing ones;
 *  2. a small starter model to download;
 *  3. a sample prompt, so the user does not land in an empty chat.
 *
 * What outlives a step (the probe results, a running download) is held here.
 */
export function SetupWizard({ onDone }: Props) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const { ramGb, existingModelsCount } = useThisMac();
  const { probes, recheck } = useBackendProbes(step === 1);
  const download = useStarterDownload();
  const { downloaded } = download;

  function finish(samplePrompt: string | null) {
    onDone({
      samplePrompt,
      modelId: downloaded?.id ?? null,
      backend: downloaded?.backend ?? null,
    });
  }

  return (
    <WizardOverlay>
      <div className="setup-wizard-modal">
        <div
          className="setup-wizard-stepper"
          data-testid="setup-wizard-stepper"
        >
          {[1, 2, 3].map((n) => (
            <div
              key={n}
              className={`setup-wizard-step-dot ${step === n ? "active" : ""} ${
                step > n ? "done" : ""
              }`}
            >
              {n}
            </div>
          ))}
        </div>

        {step === 1 && (
          <BackendStep
            probes={probes}
            onRecheck={recheck}
            onSkip={() => finish(null)}
            onNext={() => setStep(2)}
          />
        )}
        {step === 2 && (
          <StarterStep
            starters={availableStarters(probes)}
            ramGb={ramGb}
            hasModel={existingModelsCount > 0}
            download={download}
            onBack={() => setStep(1)}
            onSkip={() => setStep(3)}
            onNext={() => setStep(3)}
            onStartChatting={() => finish(null)}
          />
        )}
        {step === 3 && (
          <PromptStep
            backend={downloaded?.backend}
            onBack={() => setStep(2)}
            onDone={finish}
          />
        )}
      </div>
    </WizardOverlay>
  );
}

/**
 * Wizard overlay wrapper: focus trap, autofocus and Escape.
 *
 * Escape does not close the wizard, so a stray key cannot dump the first run.
 * It moves to the "Skip setup" button, which shows the way out.
 */
function WizardOverlay({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({
    open: true,
    onClose: () => {
      // Only the buttons that skip setup carry this attribute ("Back" shares
      // their class). Step 3 has none: go to Done.
      const skip = ref.current?.querySelector<HTMLButtonElement>(
        '[data-setup-wizard-escape="true"]',
      );
      if (skip) {
        skip.focus();
        return;
      }
      const done = ref.current?.querySelector<HTMLButtonElement>(
        '[data-testid="setup-wizard-done"]',
      );
      done?.focus();
    },
    containerRef: ref,
  });
  return (
    <div
      className="setup-wizard-overlay"
      data-testid="setup-wizard"
      role="dialog"
      aria-modal="true"
      aria-label="Setup wizard"
      ref={ref}
    >
      {children}
    </div>
  );
}
