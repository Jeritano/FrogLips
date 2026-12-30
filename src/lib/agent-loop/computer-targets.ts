/* Where a Computer Use action lands, looked up before its approval is shown so
 * the approval can name it. The native side checks again when it acts. */

import { api } from "../tauri-api";
import type { ComputerUseTarget } from "./types";

/** Tools whose input is keyboard input; it goes to one named app only. */
const KEY_TOOLS: ReadonlySet<string> = new Set(["cu_type", "cu_key"]);

/** The screenshot points a pointer action acts at (a drag's two ends), or
 *  null for other tools. */
function pointsOf(
  fnName: string,
  args: Record<string, unknown>,
): [number, number][] | null {
  const n = (k: string) => Math.round(Number(args[k] ?? 0));
  switch (fnName) {
    case "cu_click":
    case "cu_move":
    case "cu_scroll":
      return [[n("x"), n("y")]];
    case "cu_drag":
      return [
        [n("x1"), n("y1")],
        [n("x2"), n("y2")],
      ];
    default:
      return null;
  }
}

function errorText(e: unknown): string {
  return String((e as { message?: unknown } | null)?.message ?? e);
}

export type ComputerUseLookup =
  | { ok: true; target?: ComputerUseTarget }
  | { ok: false; message: string };

/**
 * For typing and keys, the app they would go to; for a pointer action, the
 * app a click at each point reaches. Refused (with the reason) when there is
 * no app to type into, input may not be sent now, or a Froglips window that
 * does not step aside is the front one at a point (for a drag, anywhere on its
 * path). Other tools need nothing.
 */
export async function lookUpComputerUseTarget(
  fnName: string,
  args: Record<string, unknown>,
): Promise<ComputerUseLookup> {
  if (KEY_TOOLS.has(fnName)) {
    try {
      return { ok: true, target: { app: await api.agentCuInputTarget() } };
    } catch (e) {
      return { ok: false, message: errorText(e) };
    }
  }
  const points = pointsOf(fnName, args);
  if (!points) return { ok: true };
  try {
    // A drag is checked along the whole path the driver moves through.
    const owners = await api.agentCuPointOwners(points, fnName === "cu_drag");
    return {
      ok: true,
      target: {
        points: points.map(([x, y], i) => ({ x, y, owner: owners[i] ?? "" })),
      },
    };
  } catch (e) {
    return { ok: false, message: errorText(e) };
  }
}
