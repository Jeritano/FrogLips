/* Pictures in tool results. They reach the model as an attached image, never
 * as base64 in the result text, and only when the model can see: a text-only
 * model rejects the whole request when one is attached. */

import type { ChatImage, ServerStatus } from "../../types";
import { prefetchVisionSupport } from "../model-capability-lookup";
import { modelSupportsVision } from "../model-capabilities";
import { CU_SCREENSHOT_TOOL } from "./dispatch";

/** The result field that holds the PNG, for each tool that takes one. */
const PICTURE_FIELD: Readonly<Record<string, string>> = {
  [CU_SCREENSHOT_TOOL]: "image_b64",
  browser_navigate: "screenshot_base64",
  browser_screenshot: "base64",
};

export function takesPicture(tool: string): boolean {
  return Object.prototype.hasOwnProperty.call(PICTURE_FIELD, tool);
}

/** Whether the model can see pictures; null when nothing says so. */
export async function modelSeesPictures(
  model: string,
  backend: string | undefined,
  status: ServerStatus | null | undefined,
): Promise<boolean | null> {
  const known = await prefetchVisionSupport(
    model,
    status ?? ({ backend: backend ?? "ollama" } as ServerStatus),
  ).catch(() => null);
  return known ?? (modelSupportsVision(model) ? true : null);
}

/**
 * Take the picture out of a tool result. `sees` as {@link modelSeesPictures}
 * says. A result without one is returned unchanged.
 */
export function takePicture(
  tool: string,
  result: string,
  sees: boolean | null,
): { result: string; picture?: ChatImage } {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(result) as Record<string, unknown>;
  } catch {
    return { result };
  }
  const field = PICTURE_FIELD[tool];
  const base64 = body?.[field];
  if (typeof base64 !== "string" || body.ok === false) return { result };
  const { [field]: _png, mime, bytes, path: _path, ...rest } = body;
  if (!base64) return { result: JSON.stringify(rest) };
  const picture: ChatImage = {
    base64,
    mime: typeof mime === "string" ? mime : "image/png",
    size_bytes:
      typeof bytes === "number" ? bytes : Math.floor((base64.length * 3) / 4),
    filename: "screenshot.png",
  };

  if (tool === CU_SCREENSHOT_TOOL) {
    // The picture is all this tool gives, so only a sure "no" withholds it.
    if (sees === false) {
      return {
        result: JSON.stringify({
          ok: false,
          kind: "no_vision",
          message:
            "The model in use cannot see pictures, so it cannot work from the screen. Stop and tell the user to pick a model that can see images for Computer Use.",
        }),
      };
    }
    return {
      result: JSON.stringify({
        ...rest,
        captured: true,
        note: "Screenshot attached as the next image. Click coordinates are in this image's pixel space (img_w×img_h).",
      }),
      picture,
    };
  }
  if (sees !== true) {
    return {
      result: JSON.stringify({
        ...rest,
        note: "The model in use may not see pictures, so none is attached. Read the page with browser_get_text.",
      }),
    };
  }
  return {
    result: JSON.stringify({
      ...rest,
      note: "A picture of the page is attached as the next image.",
    }),
    picture,
  };
}
