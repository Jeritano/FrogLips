import {
  parseFileVariables,
  quoteArg,
  splitArgs,
} from "../../lib/mcp-servers";
import type { McpRegistryEntry, McpServerConfig } from "../../types";
import { packageLaunch } from "./registry-entry";

/** What the user typed for a server to add. */
export interface ServerForm {
  kind: "stdio" | "remote";
  name: string;
  command: string;
  args: string;
  env: string;
  envFiles: string;
  url: string;
  token: string;
}

export const EMPTY_FORM: ServerForm = {
  kind: "stdio",
  name: "",
  command: "",
  args: "",
  env: "",
  envFiles: "",
  url: "",
  token: "",
};

/** The form filled in for a registry entry; without a command when this app
 *  does not know how to start it. */
export function formForEntry(e: McpRegistryEntry, name: string): ServerForm {
  // Remote: opened rather than connected, so a token can be pasted if needed.
  if (e.transport === "remote" && e.remote_url)
    return { ...EMPTY_FORM, kind: "remote", name, url: e.remote_url };
  const launch = packageLaunch(e);
  if (!launch) return { ...EMPTY_FORM, name };
  return {
    ...EMPTY_FORM,
    name,
    command: launch.command,
    args: launch.args.map(quoteArg).join(" "),
    env: e.env_required.length
      ? JSON.stringify(Object.fromEntries(e.env_required.map((v) => [v, ""])))
      : "",
  };
}

/** The server to start and save under `name`, or what is wrong with the form.
 *  The token is not part of it: that goes to the Keychain. */
export function configFromForm(
  form: ServerForm,
  name: string,
): McpServerConfig | { error: string } {
  if (form.kind === "remote") {
    const url = form.url.trim();
    if (!url) return { error: "Remote URL required." };
    return { name, command: "", url, enabled: true };
  }
  let env: Record<string, string> | undefined;
  if (form.env.trim()) {
    const parsed = parseEnv(form.env);
    if (!parsed) return { error: "Env must be a JSON object." };
    env = parsed;
  }
  const envFiles = parseFileVariables(form.envFiles);
  return {
    name,
    command: form.command.trim(),
    args: splitArgs(form.args),
    env,
    ...(envFiles.length > 0 ? { env_files: envFiles } : {}),
    enabled: true,
  };
}

/** The variables in `text`, or null when it is not a JSON object. */
function parseEnv(text: string): Record<string, string> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    // Lists, single values and null are JSON too.
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed as Record<string, string>;
  } catch {
    return null;
  }
}
