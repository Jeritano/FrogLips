/**
 * The bridge calls every flow run makes before its first card: hold the
 * workspace, read the tool settings and the project policy. Spread into a test's
 * `api` mock; override a field to test that path.
 */
export const RUN_ENV_API = {
  agentRunBegin: async () => ({
    token: "run-test",
    workspace_root: null,
    unavailable: null,
  }),
  agentRunEnd: async () => true,
  agentWorkspaceStatus: async () => ({ workspace_root: null, unavailable: null }),
  settingsGet: async () => ({}),
  policyLoad: async () => null,
  agentAuditRecord: async () => undefined,
};
