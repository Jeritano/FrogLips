import { describe, expect, it } from "vitest";
import { installExactInputs } from "../exact-inputs";

describe("one-line boxes", () => {
  it("keep what is typed; longer text keeps the system's corrections", () => {
    installExactInputs();
    document.body.innerHTML = "<input><textarea></textarea>";
    const [box, text] = [...document.body.children] as HTMLElement[];
    box.focus();
    text.focus();
    expect(box.getAttribute("autocorrect")).toBe("off");
    expect(box.getAttribute("autocapitalize")).toBe("off");
    expect(box.getAttribute("spellcheck")).toBe("false");
    expect(text.hasAttribute("autocorrect")).toBe(false);
  });
});
