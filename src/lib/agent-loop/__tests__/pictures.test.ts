import { describe, expect, it, vi } from "vitest";

vi.mock("../../tauri-api", () => ({ api: { modelMetadata: vi.fn() } }));

import { api } from "../../tauri-api";
import { __clearVisionCacheForTest } from "../../model-capability-lookup";
import { modelSeesPictures, takePicture, takesPicture } from "../pictures";

const PNG = "aGVsbG8=";
const page = JSON.stringify({
  status: 200,
  title: "T",
  url: "http://a/",
  screenshot_base64: PNG,
});
const screen = JSON.stringify({
  ok: true,
  image_b64: PNG,
  mime: "image/png",
  img_w: 10,
  img_h: 5,
  bytes: 5,
});

describe("takePicture", () => {
  it("attaches a page picture for a model that sees, and keeps it out of the text", () => {
    const t = takePicture("browser_navigate", page, true);
    expect(t.picture).toMatchObject({ base64: PNG, mime: "image/png" });
    expect(t.result).not.toContain(PNG);
    expect(JSON.parse(t.result)).toMatchObject({
      status: 200,
      title: "T",
      url: "http://a/",
    });
  });

  it.each([false, null])(
    "sends no page picture when the model may not see (%s)",
    (sees) => {
      for (const [tool, body] of [
        ["browser_navigate", page],
        ["browser_screenshot", JSON.stringify({ base64: PNG })],
      ]) {
        const t = takePicture(tool, body, sees);
        expect(t.picture).toBeUndefined();
        expect(t.result).not.toContain(PNG);
        expect(t.result).toContain("browser_get_text");
      }
    },
  );

  it("withholds a screen picture only from a model known not to see", () => {
    expect(takePicture("cu_screenshot", screen, null).picture?.base64).toBe(
      PNG,
    );
    expect(
      JSON.parse(takePicture("cu_screenshot", screen, true).result),
    ).toMatchObject({
      captured: true,
      img_w: 10,
    });
    const blind = takePicture("cu_screenshot", screen, false);
    expect(blind.picture).toBeUndefined();
    expect(JSON.parse(blind.result)).toMatchObject({
      ok: false,
      kind: "no_vision",
    });
  });

  it("leaves other results alone", () => {
    expect(takesPicture("read_file")).toBe(false);
    expect(takesPicture("toString")).toBe(false);
    for (const r of [
      "not json",
      '{"ok":false,"message":"x"}',
      '{"status":0,"url":"u"}',
      "null",
    ]) {
      expect(takePicture("browser_navigate", r, true)).toEqual({ result: r });
    }
  });
});

describe("modelSeesPictures", () => {
  it("trusts the backend, then the name, and otherwise says it does not know", async () => {
    __clearVisionCacheForTest();
    const meta = vi.mocked(api.modelMetadata);
    meta.mockResolvedValueOnce({ vision: false } as never);
    expect(await modelSeesPictures("hermes3:8b", "ollama", null)).toBe(false);
    meta.mockResolvedValue({ vision: null } as never);
    expect(await modelSeesPictures("llava:13b", "custom", null)).toBe(true);
    expect(await modelSeesPictures("something", "custom", null)).toBeNull();
  });
});
