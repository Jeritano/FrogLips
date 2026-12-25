import { describe, expect, it } from "vitest";
import { ignoreStrayDrops } from "../stray-drops";

function drag(type: string, types: string[]) {
  const e = new Event(type, { cancelable: true, bubbles: true });
  Object.assign(e, { dataTransfer: { types, dropEffect: "copy" } });
  return e as Event & { dataTransfer: { dropEffect: string } };
}

describe("ignoreStrayDrops", () => {
  const page = new EventTarget();
  ignoreStrayDrops(page);

  it("stops the browser from opening a dropped file", () => {
    for (const type of ["dragover", "drop"]) {
      const e = drag(type, ["Files"]);
      page.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(true);
      expect(e.dataTransfer.dropEffect).toBe("none");
    }
  });

  it("leaves dragged text, and drops the page takes, alone", () => {
    const text = drag("drop", ["text/plain"]);
    page.dispatchEvent(text);
    expect(text.defaultPrevented).toBe(false);

    const taken = drag("dragover", ["Files"]);
    taken.preventDefault();
    page.dispatchEvent(taken);
    expect(taken.dataTransfer.dropEffect).toBe("copy");
  });
});
