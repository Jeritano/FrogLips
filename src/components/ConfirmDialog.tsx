import { useRef, type ReactNode, type RefObject } from "react";
import { useModalA11y } from "../lib/use-modal-a11y";
import { isBackdropClick } from "../lib/backdrop";

interface Props {
  /** Accessible dialog label. */
  ariaLabel: string;
  /** Title row content. */
  title: ReactNode;
  /** Body content between title and actions. */
  children?: ReactNode;
  /** Action buttons (caller owns text + handlers). */
  actions: ReactNode;
  /** Invoked on overlay backdrop click or Escape. */
  onDismiss: () => void;
  /** Pass `false` for a window that can appear by itself on any page: a click
   *  meant for the page underneath must not answer it. Escape still does. */
  outsideClickDismisses?: boolean;
  /** Extra class on the inner box (e.g. risk-destructive). */
  boxClassName?: string;
  /** Test id on the overlay. */
  "data-testid"?: string;
  /** Pass `false` for modals that focus a custom element themselves
   *  (e.g. an empty textarea the user must fill before submitting). */
  autoFocus?: boolean;
  /** The scrolling area between the title and the actions. */
  bodyRef?: RefObject<HTMLDivElement | null>;
  /** When set, the body is a labelled region that takes keyboard focus, so
   *  it can be scrolled from the keyboard. */
  bodyLabel?: string;
}

/**
 * Reusable agent-style confirmation modal. Consolidates the four structurally
 * identical inline modals from ChatWindow (ask-user, edit, citation-open,
 * tool-confirm): a backdrop overlay that dismisses on outside-click / Escape
 * plus an `aria-modal` dialog box. Each call site supplies its own title,
 * body and action buttons so behavior + copy stay identical.
 */
export function ConfirmDialog({
  ariaLabel,
  title,
  children,
  actions,
  onDismiss,
  outsideClickDismisses = true,
  boxClassName,
  autoFocus,
  bodyRef,
  bodyLabel,
  ...rest
}: Props) {
  // Audit H9 (2026-05-27): the four ConfirmDialog instances in ChatWindow
  // (ask-user / edit-message / citation-open / tool-confirm) previously
  // mounted without any focus management. Keyboard-only users tabbed into
  // the underlying ChatWindow with the modal technically open. Worse,
  // on the destructive-tool path the Allow button is disabled until a
  // checkbox is ticked — without auto-focus the user had no keyboard
  // path to the checkbox. Now wired through the shared a11y kit:
  // focus trap, Escape-to-close at the document level (Safari address
  // bar steal-safe), autofocus on open, and focus restoration on close.
  const boxRef = useRef<HTMLDivElement>(null);
  useModalA11y({
    open: true,
    onClose: onDismiss,
    containerRef: boxRef,
    autoFocus,
  });
  return (
    <div
      className="agent-confirm-overlay"
      data-testid={rest["data-testid"]}
      onClick={(e) =>
        outsideClickDismisses && isBackdropClick(e) && onDismiss()
      }
    >
      <div
        ref={boxRef}
        className={`agent-confirm-box${boxClassName ? ` ${boxClassName}` : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
      >
        {/* Title and actions stay in view; only the body scrolls. */}
        <div className="agent-confirm-title">{title}</div>
        <div
          className="agent-confirm-body"
          ref={bodyRef}
          {...(bodyLabel
            ? { role: "region", "aria-label": bodyLabel, tabIndex: 0 }
            : {})}
        >
          {children}
        </div>
        <div className="agent-confirm-actions">{actions}</div>
      </div>
    </div>
  );
}
