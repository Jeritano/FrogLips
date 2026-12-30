import { normalizeServerName } from "../../lib/mcp-servers";
import type { McpRegistryEntry, McpServerConfig } from "../../types";

/** The command that starts a package entry, or null if this app cannot. */
export function packageLaunch(
  e: McpRegistryEntry,
): { command: string; args: string[] } | null {
  if (!e.package_name) return null;
  switch (e.package_registry) {
    case "npm":
      return {
        command: "npx",
        args: ["-y", e.package_name, ...e.package_args],
      };
    case "pypi":
      return { command: "uvx", args: [e.package_name, ...e.package_args] };
    default:
      return null;
  }
}

/** True when `c` is the server this registry entry would add. The name alone
 *  does not say: different entries often end in the same word. */
export function isEntryConfig(
  c: McpServerConfig,
  e: McpRegistryEntry,
): boolean {
  if (e.transport === "remote") return !!e.remote_url && c.url === e.remote_url;
  const launch = packageLaunch(e);
  return (
    !!launch &&
    !c.url &&
    c.command === launch.command &&
    (c.args ?? []).includes(e.package_name!)
  );
}

/** What the user has to fill in before a package can start, if anything. */
export function stillNeeded(e: McpRegistryEntry): string | null {
  const values = e.package_args.filter((a) => a.startsWith("<"));
  const needs = [
    values.length > 0 && `a value for ${values.join(", ")} in the arguments`,
    e.env_required.length > 0 && `${e.env_required.join(", ")} in the env JSON`,
  ].filter(Boolean);
  return needs.length
    ? `Before you connect, fill in ${needs.join(" and ")}.`
    : null;
}

/** Sanitize a registry id into a valid server name. */
export function deriveName(id: string): string {
  return normalizeServerName(id.split("/").pop() ?? id);
}

/** A name for this entry that no server in `configs` has. */
export function freeName(
  e: McpRegistryEntry,
  configs: readonly McpServerConfig[],
): string {
  const base = deriveName(e.id);
  let name = base;
  for (let n = 2; configs.some((c) => c.name === name); n++)
    name = normalizeServerName(`${base.slice(0, 60)}-${n}`);
  return name;
}
