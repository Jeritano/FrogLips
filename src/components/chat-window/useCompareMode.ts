import { useEffect, useState } from "react";

/**
 * Compare: one prompt to 2–3 models side by side, in place of the message box.
 * The choice is remembered between starts, but Compare is only shown while a
 * model runs: without one it would leave the user no usable message box. Only
 * the button and closing it change what is remembered.
 */
export function useCompareMode(running: boolean) {
  const [compareMode, setCompareMode] = useState<boolean>(
    () => localStorage.getItem("chat.compareMode") === "1",
  );
  useEffect(() => {
    if (!running) {
      if (compareMode) setCompareMode(false);
    } else if (
      !compareMode &&
      localStorage.getItem("chat.compareMode") === "1"
    ) {
      setCompareMode(true);
    }
  }, [running, compareMode]);

  const toggleCompare = () =>
    setCompareMode((v) => {
      const next = !v;
      localStorage.setItem("chat.compareMode", next ? "1" : "0");
      return next;
    });
  const closeCompare = () => {
    localStorage.setItem("chat.compareMode", "0");
    setCompareMode(false);
  };
  return { compareMode, toggleCompare, closeCompare };
}
