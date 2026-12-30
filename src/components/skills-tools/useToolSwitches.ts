import { useCallback } from "react";
import {
  useSettingsField,
  useSettingsGetter,
  useUpdateSettings,
} from "../../contexts/SettingsContext";
import { announce } from "../../lib/announce";

/** Stable empty array so the `disabled_tools` selector keeps a referentially
 *  stable default (required by useSettingsField's input-keyed cache). */
const EMPTY_STRINGS: string[] = [];

/** Which built-in tools are on. A tool is on unless its name is in
 *  `settings.disabled_tools`. */
export function useToolSwitches(onError: (e: string | null) => void) {
  const disabledTools = useSettingsField(
    (s) => s?.disabled_tools ?? EMPTY_STRINGS,
  );
  const updateSettings = useUpdateSettings();
  const getSettings = useSettingsGetter();

  const isOn = (name: string) => !disabledTools.includes(name);

  const setToolEnabled = useCallback(
    async (name: string, enabled: boolean) => {
      const current = (await getSettings()).disabled_tools ?? [];
      const set = new Set(current);
      if (enabled) set.delete(name);
      else set.add(name);
      try {
        await updateSettings({ disabled_tools: [...set] });
        announce(enabled ? `Enabled tool ${name}` : `Disabled tool ${name}`);
      } catch (e) {
        onError(`Toggle failed: ${e}`);
      }
    },
    [getSettings, updateSettings, onError],
  );

  // Per-category bulk toggle: turn the whole category ON or OFF.
  const setCategoryEnabled = useCallback(
    async (names: string[], enabled: boolean) => {
      const current = (await getSettings()).disabled_tools ?? [];
      const set = new Set(current);
      for (const n of names) {
        if (enabled) set.delete(n);
        else set.add(n);
      }
      try {
        await updateSettings({ disabled_tools: [...set] });
      } catch (e) {
        onError(`Toggle failed: ${e}`);
      }
    },
    [getSettings, updateSettings, onError],
  );

  return { isOn, setToolEnabled, setCategoryEnabled };
}
