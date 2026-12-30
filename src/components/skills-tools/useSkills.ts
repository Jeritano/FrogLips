import { useCallback, useEffect, useState } from "react";
import { announce } from "../../lib/announce";
import { logDiag } from "../../lib/diagnostics";
import { hasOwnKey } from "../../lib/own-key";
import { api } from "../../lib/tauri-api";
import type { ClaudeSkillSummary } from "../../types";

/** The imported skills, with switching one on or off and pinning it. */
export function useSkills(onError: (e: string | null) => void) {
  const [list, setList] = useState<ClaudeSkillSummary[]>([]);
  const [loading, setLoading] = useState(false);
  // Per-skill optimistic toggle: name → pending bool. Reverts on failure.
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await api.claudeSkillList(false);
      setList(rows);
      setOptimistic({});
    } catch (e) {
      onError(`Load failed: ${e}`);
      logDiag({
        level: "warn",
        source: "skills-tools",
        message: "claudeSkillList failed",
        detail: e,
      });
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const isEnabled = useCallback(
    (s: ClaudeSkillSummary) =>
      hasOwnKey(optimistic, s.name) ? optimistic[s.name] : s.enabled,
    [optimistic],
  );

  const onToggle = useCallback(
    async (s: ClaudeSkillSummary) => {
      const next = !isEnabled(s);
      setOptimistic((m) => ({ ...m, [s.name]: next }));
      try {
        await api.claudeSkillSetEnabled(s.name, next);
        announce(next ? `Enabled skill ${s.name}` : `Disabled skill ${s.name}`);
      } catch (e) {
        // Revert the optimistic flag for just this skill.
        setOptimistic((m) =>
          Object.fromEntries(Object.entries(m).filter(([k]) => k !== s.name)),
        );
        onError(`Toggle failed: ${e}`);
      }
    },
    [isEnabled, onError],
  );

  const onTogglePinned = useCallback(
    async (s: ClaudeSkillSummary) => {
      try {
        await api.claudeSkillSetPinned(s.name, !s.pinned);
        announce(
          !s.pinned ? `Pinned skill ${s.name}` : `Unpinned skill ${s.name}`,
        );
        await refresh();
      } catch (e) {
        onError(`Pin failed: ${e}`);
      }
    },
    [refresh, onError],
  );

  return {
    list,
    loading,
    refresh,
    isEnabled,
    toggle: onToggle,
    togglePinned: onTogglePinned,
  };
}
