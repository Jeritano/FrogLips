import { useMemo, useState } from "react";

/** The windows drawn over the app, each open or closed on its own. */
export type WindowId =
  | "dashboard"
  | "memories"
  | "aboutYou"
  | "appearance"
  | "diagnostics"
  | "privacy"
  | "palette"
  | "shortcuts"
  | "settings"
  | "branches";

export interface AppWindowsState {
  isOpen: Partial<Record<WindowId, boolean>>;
  /** These three never change, so an effect or a memo may keep them. */
  open: (id: WindowId) => void;
  close: (id: WindowId) => void;
  toggle: (id: WindowId) => void;
}

export function useAppWindows(): AppWindowsState {
  const [isOpen, setIsOpen] = useState<AppWindowsState["isOpen"]>({});
  const actions = useMemo(() => {
    const put = (id: WindowId, next: (was: boolean) => boolean) =>
      setIsOpen((all) => {
        const was = all[id] ?? false;
        const on = next(was);
        return on === was ? all : { ...all, [id]: on };
      });
    return {
      open: (id: WindowId) => put(id, () => true),
      close: (id: WindowId) => put(id, () => false),
      toggle: (id: WindowId) => put(id, (was) => !was),
    };
  }, []);
  return { isOpen, ...actions };
}
