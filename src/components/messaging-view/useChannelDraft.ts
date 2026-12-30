import { useCallback, useEffect, useMemo, useState } from "react";
import type { ChanCfg, ChannelSpec } from "./channels";

/** What is typed on a channel's page. It starts from the saved settings, and
 *  `buildCfg` gives the settings to save. */
export function useChannelDraft(chan: ChannelSpec, cfg: ChanCfg) {
  // `chan` is recomputed every render; memoize its fields so callbacks that
  // depend on them don't churn. Keyed on chan.id (the only thing that changes).
  const chanFields = useMemo(() => chan.fields ?? [], [chan.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const [secret, setSecret] = useState("");
  const [allowed, setAllowed] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [groups, setGroups] = useState(false);

  useEffect(() => {
    setSecret("");
  }, [chan.id]);

  // Load drafts when the selected channel, or its own saved config, changes.
  // Any other settings write refetches the whole blob and must not undo typing;
  // the enable switch is left out because it has no draft.
  const savedCfg = JSON.stringify({ ...cfg, enabled: undefined });
  useEffect(() => {
    setAllowed((cfg.allowed_user_ids ?? []).join(", "));
    const fd: Record<string, string> = {};
    for (const f of chanFields) {
      const v = cfg[f.key];
      fd[f.key] = v == null ? "" : String(v);
    }
    setFields(fd);
    setGroups(cfg.allow_groups === true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chan.id, savedCfg]);

  const parsedAllowed = useCallback(
    () =>
      allowed
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    [allowed],
  );

  const buildCfg = useCallback((): ChanCfg => {
    const out: ChanCfg = { ...cfg, allowed_user_ids: parsedAllowed() };
    if (chan.groups) out.allow_groups = groups;
    for (const f of chanFields) {
      const raw = (fields[f.key] ?? "").trim();
      if (f.numeric) {
        // Only persist a valid positive port. An empty/garbage value is left
        // unset so the connector default applies — never coerced to 0, which
        // both layers reject.
        const n = Number(raw);
        if (raw !== "" && Number.isInteger(n) && n > 0) out[f.key] = n;
        else delete out[f.key];
      } else {
        out[f.key] = raw;
      }
    }
    return out;
  }, [cfg, chan.groups, chanFields, fields, groups, parsedAllowed]);

  const setField = (key: string, value: string) =>
    setFields((d) => ({ ...d, [key]: value }));

  return {
    secret,
    setSecret,
    allowed,
    setAllowed,
    fields,
    setField,
    groups,
    setGroups,
    parsedAllowed,
    buildCfg,
  };
}
