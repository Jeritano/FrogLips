import { useRef, useState } from "react";
import { Toast } from "../components/Toast";
import { useUpdateCheck } from "../hooks/useUpdateCheck";
import { logDiag } from "../lib/diagnostics";

/** Offers a new version found by the background check. */
export function UpdateToast({
  onError,
}: {
  onError: (message: string) => void;
}) {
  const update = useUpdateCheck();
  const [dismissed, setDismissed] = useState(false);
  const [installing, setInstalling] = useState(false);
  // The toast dismisses itself right after its action; that one is ignored.
  const keepToast = useRef(false);
  if (!update || dismissed) return null;
  return (
    <Toast
      message={
        installing
          ? `Updating to v${update.version}…`
          : `Update available — v${update.version}`
      }
      actionLabel={installing ? undefined : "Update & restart"}
      onAction={() => {
        keepToast.current = true;
        setInstalling(true);
        void update.install().catch((e) => {
          setInstalling(false);
          setDismissed(false);
          logDiag({
            level: "warn",
            source: "updater",
            message: "update install failed",
            detail: e,
          });
          onError(`Update failed: ${e}`);
        });
      }}
      onDismiss={() => {
        if (keepToast.current) keepToast.current = false;
        else setDismissed(true);
      }}
      durationMs={3_600_000}
    />
  );
}
