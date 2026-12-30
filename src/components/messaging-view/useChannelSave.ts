import { useCallback, useEffect, useRef, useState } from "react";
import { useSettings, useUpdateSettings } from "../../contexts/SettingsContext";
import { api } from "../../lib/tauri-api";
import type { MessagingConfig } from "../../types";
import type { ChanCfg } from "./channels";
import type { useChannelDraft } from "./useChannelDraft";

/** Saves the draft of the selected channel, checks it with the service and
 *  switches the channel on or off. `message` is what came of it. */
export function useChannelSave(
  selected: string,
  { secret, setSecret, buildCfg }: ReturnType<typeof useChannelDraft>,
) {
  const settings = useSettings();
  const updateSettings = useUpdateSettings();
  // The channel whose secret is known to be saved. The answer for the selected
  // one may still be on its way, and then it is not claimed.
  const [savedFor, setSavedFor] = useState<string | null>(null);
  const hasToken = savedFor === selected;
  // Tagged with its channel: a check can finish after another one is selected.
  const [validate, setValidate] = useState<{
    channel: string;
    text: string;
  } | null>(null);
  const message = validate?.channel === selected ? validate.text : null;
  const [busy, setBusy] = useState(false);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  useEffect(() => {
    setValidate(null);
  }, [selected]);

  useEffect(() => {
    let alive = true;
    void api
      .messagingHasToken(selected)
      .catch(() => false)
      .then((has) => {
        if (alive) setSavedFor(has ? selected : null);
      });
    return () => {
      alive = false;
    };
  }, [selected, settings?.messaging]);

  const writeCfg = useCallback(
    async (next: ChanCfg) => {
      const messaging: MessagingConfig = {
        ...(settings?.messaging ?? {}),
        [selected]: next,
      } as MessagingConfig;
      await updateSettings({ messaging });
    },
    [settings, selected, updateSettings],
  );

  const saveChanges = useCallback(async () => {
    setBusy(true);
    setValidate(null);
    const report = (text: string) => setValidate({ channel: selected, text });
    try {
      const newSecret = secret.trim();
      if (newSecret) {
        await api.messagingSetToken(selected, newSecret);
        if (selectedRef.current === selected) {
          setSavedFor(selected);
          setSecret("");
        }
      }
      const next = buildCfg();
      await writeCfg(next);
      try {
        const label = await api.messagingValidate(selected);
        // Unchanged settings do not restart the channel, a new secret must.
        if (newSecret && next.enabled) await api.messagingStart(selected);
        report(`✓ ${label}`);
      } catch (e) {
        report(`✗ ${e}`);
      }
    } catch (e) {
      report(`✗ ${e}`);
    } finally {
      setBusy(false);
    }
  }, [secret, selected, writeCfg, buildCfg]);

  const toggleEnabled = useCallback(
    async (on: boolean) => {
      setValidate(null);
      try {
        await writeCfg({ ...buildCfg(), enabled: on });
      } catch (e) {
        // Surface a rejected enable (e.g. validator refuses an incomplete
        // config) instead of silently reverting with no explanation.
        setValidate({ channel: selected, text: `✗ ${e}` });
      }
    },
    [selected, writeCfg, buildCfg],
  );

  return { hasToken, busy, message, saveChanges, toggleEnabled };
}
