import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** The place in the app's top bar where the page puts its header. */
export function useTopbarSlot(): HTMLElement | null {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(
    () => setSlot(document.getElementById("roundtable-topbar-slot")),
    [],
  );
  return slot;
}

interface TopbarProps {
  /** From `useTopbarSlot`; without one the header sits on the page itself. */
  slot: HTMLElement | null;
  className: "rt-live-head" | "rt-setup-head";
  /** Puts the parts straight into the top bar, without a box around them. */
  bare?: boolean;
  children: ReactNode;
}

/** The header of a view: in the row of the theme button when there is a slot. */
export function Topbar({ slot, className, bare, children }: TopbarProps) {
  if (!slot) return <div className={className}>{children}</div>;
  return createPortal(
    bare ? children : <div className={`${className} in-topbar`}>{children}</div>,
    slot,
  );
}
