import { useQuickPromptToast } from "../../hooks/useQuickPromptToast";
import { shownText } from "../../lib/copy-text";
import { logDiag } from "../../lib/diagnostics";

/**
 * Says that a prompt from the menu bar was answered; a click copies the reply.
 * It is only copied: nothing is sent and no chat is created.
 */
export function QuickReplyToast() {
  const { quickToast, dismissToast } = useQuickPromptToast();
  if (!quickToast) return null;

  const activate = () => {
    if (quickToast.error) {
      dismissToast();
      return;
    }
    try {
      navigator.clipboard.writeText(shownText(quickToast.reply)).catch((err) =>
        logDiag({
          level: "info",
          source: "chat-window",
          message: "quick-toast clipboard.writeText rejected",
          detail: err,
        }),
      );
    } catch (err) {
      logDiag({
        level: "info",
        source: "chat-window",
        message: "quick-toast clipboard write threw synchronously",
        detail: err,
      });
    }
    dismissToast();
  };
  return (
    <div
      className="quick-toast"
      data-testid="quick-prompt-toast"
      role={quickToast.error ? "alert" : "button"}
      aria-label={
        quickToast.error ? undefined : "Copy quick reply to clipboard"
      }
      tabIndex={0}
      onClick={activate}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      }}
    >
      {quickToast.error ? (
        <span>Quick prompt failed: {quickToast.error}</span>
      ) : (
        <span>
          Quick reply ready ↗{" "}
          <em style={{ color: "var(--text-muted)", fontStyle: "normal" }}>
            (click to copy)
          </em>
        </span>
      )}
    </div>
  );
}
