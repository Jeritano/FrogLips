/* The process a `kill_process` call would signal, looked up before its approval
 * is shown so the approval can name it. The native side signals that process
 * only, and none when another one has taken its id since. */

import { api, type KillTarget } from "../tauri-api";

export type KillLookup =
  | { ok: true; target: KillTarget }
  | { ok: false; kind: string; message: string };

/** The kind and message of a native error, which arrives as JSON text. */
function nativeError(e: unknown): { kind: string; message: string } {
  const text = String((e as { message?: unknown } | null)?.message ?? e);
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "message" in parsed) {
      const { kind, message } = parsed as { kind?: unknown; message: unknown };
      return {
        kind: typeof kind === "string" ? kind : "kill_failed",
        message: String(message),
      };
    }
  } catch {
    /* plain text */
  }
  return { kind: "kill_failed", message: text };
}

/** The process and signal these `kill_process` arguments name, or why nothing
 *  may be sent there. */
export async function lookUpKillTarget(
  args: Record<string, unknown>,
): Promise<KillLookup> {
  const pid = typeof args.pid === "number" ? Math.floor(args.pid) : -1;
  if (!(pid >= 2)) {
    return { ok: false, kind: "invalid_argument", message: "pid must be >= 2" };
  }
  try {
    const target = await api.agentKillTarget(
      pid,
      typeof args.signal === "string" ? args.signal : undefined,
    );
    return { ok: true, target };
  } catch (e) {
    return { ok: false, ...nativeError(e) };
  }
}
