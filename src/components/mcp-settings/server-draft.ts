import {
  normalizeServerName,
  parseFileVariables,
  splitArgs,
} from "../../lib/mcp-servers";
import type { McpServerConfig } from "../../types";

/** What the user typed for a server to add. */
export interface ServerDraft {
  name: string;
  command: string;
  args: string;
  env: string;
  files: string;
}

export const EMPTY_DRAFT: ServerDraft = {
  name: "",
  command: "",
  args: "",
  env: "",
  files: "",
};

/** The server to start and save, or what is wrong with the draft. `configs` are
 *  the servers that exist already. */
export function configFromDraft(
  draft: ServerDraft,
  configs: readonly McpServerConfig[],
): McpServerConfig | { error: string } {
  const rawName = draft.name.trim();
  const command = draft.command.trim();
  if (!rawName || !command) return { error: "Name and command are required." };
  const name = normalizeServerName(rawName);
  if (configs.some((c) => c.name === name)) {
    return { error: `A server named '${name}' already exists.` };
  }
  const env: Record<string, string> = {};
  if (draft.env.trim()) {
    try {
      const parsed = JSON.parse(draft.env);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { error: 'env must be a JSON object, e.g. {"FOO":"bar"}' };
      }
      for (const [k, v] of Object.entries(parsed)) {
        if (!["string", "number", "boolean"].includes(typeof v)) {
          return { error: `env '${k}' must be a text value` };
        }
        env[k] = String(v);
      }
    } catch (e) {
      return { error: `env must be valid JSON: ${e}` };
    }
  }
  const envFiles = parseFileVariables(draft.files);
  return {
    name,
    command,
    args: splitArgs(draft.args),
    env,
    ...(envFiles.length > 0 ? { env_files: envFiles } : {}),
    enabled: true,
  };
}
