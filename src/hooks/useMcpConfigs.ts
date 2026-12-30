import { useEffect, useRef, useState } from "react";
import {
  useSettingsGetter,
  useUpdateSettings,
} from "../contexts/SettingsContext";
import {
  errorText,
  persistConfigs,
  readCachedConfigs,
  reconcileConfigs,
} from "../lib/mcp-servers";
import type { McpServerConfig } from "../types";

/**
 * The MCP servers the user has set up, saved in settings.json (see
 * lib/mcp-servers). The first paint comes from the pre-paint cache, so the list
 * is not empty for the frame before settings_get resolves. Servers an older
 * version kept only in the cache are saved, so none is lost.
 *
 * `configsRef` is the list as it is now, for a save that follows a slow start.
 * `setErr` must keep one identity.
 */
export function useMcpConfigs(setErr: (message: string) => void) {
  const [configs, setConfigs] = useState<McpServerConfig[]>(() =>
    readCachedConfigs(),
  );
  const configsRef = useRef(configs);
  configsRef.current = configs;
  const getSettings = useSettingsGetter();
  const updateSettings = useUpdateSettings();

  useEffect(() => {
    let cancelled = false;
    void getSettings()
      .then((s) => {
        if (cancelled) return;
        const { configs: reconciled, migrated } = reconcileConfigs(s);
        setConfigs(reconciled);
        if (migrated)
          persistConfigs(reconciled, updateSettings).catch((e) =>
            setErr(`Couldn't save MCP servers: ${errorText(e)}`),
          );
      })
      .catch(() => {
        /* keep the cached list — settings_get unavailable this session */
      });
    return () => {
      cancelled = true;
    };
  }, [getSettings, updateSettings, setErr]);

  return { configs, setConfigs, configsRef, updateSettings };
}
