import { describe, expect, it } from "vitest";
import {
  asksForFile,
  codeBlocks,
  extensionForLang,
  fileSizedBlocks,
  pastedNewFile,
  requestedNewFile,
  suggestFilename,
  unsavedCodeNote,
} from "../unsaved-code";

const PY = "```python\nimport curses\ndef main():\n    pass\nmain()\n```";

describe("codeBlocks", () => {
  it("reads language and body, in order", () => {
    expect(codeBlocks(`a\n${PY}\nb\n~~~js\nx\n~~~`)).toEqual([
      {
        lang: "python",
        code: "import curses\ndef main():\n    pass\nmain()",
        closed: true,
      },
      { lang: "js", code: "x", closed: true },
    ]);
  });
  it("keeps a fence that was cut off before it closed", () => {
    expect(codeBlocks("```py\na = 1\nb = 2")).toEqual([
      { lang: "py", code: "a = 1\nb = 2", closed: false },
    ]);
  });
  it("keeps shorter fences inside a longer one", () => {
    expect(codeBlocks("````md\n```js\nx\n```\n````")).toEqual([
      { lang: "md", code: "```js\nx\n```", closed: true },
    ]);
  });
  it("does not count a short command as a file", () => {
    expect(fileSizedBlocks("```bash\npython snake.py\n```")).toEqual([]);
    expect(fileSizedBlocks(PY)).toHaveLength(1);
  });
});

describe("asksForFile", () => {
  it.each([
    "create a file called snake.py",
    "write index.html for me",
    "save this to my desktop",
  ])("strict: %s", (t) => expect(asksForFile(t, false)).toBe(true));
  it("takes 'build me a game' as files only in agent mode", () => {
    expect(asksForFile("build me a snake game", true)).toBe(true);
    expect(asksForFile("build me a snake game", false)).toBe(false);
  });
  it.each([
    "what does this function do?",
    "show me a for loop",
    "how do I save a file in Python?",
  ])(
    "neither: %s",
    (t) => expect(asksForFile(t, true)).toBe(false),
  );
});

describe("suggestFilename", () => {
  it("uses the name the user gave when the type matches", () => {
    expect(suggestFilename("create snake.py", "python")).toBe("snake.py");
    expect(suggestFilename("create snake.py", "html")).toBe("snippet.html");
    expect(suggestFilename("make a game", "constructor")).toBe("snippet.txt");
  });
  it("never suggests a folder", () => {
    expect(suggestFilename("write ../../x/evil.py", "python")).toBe("evil.py");
  });
  it("maps languages", () => expect(extensionForLang("Rust")).toBe("rs"));
});

describe("requestedNewFile", () => {
  it("takes one plainly named new file", () => {
    expect(requestedNewFile("Create a file called snake.py with a game")).toBe(
      "snake.py",
    );
    expect(requestedNewFile("write snake.py. snake.py should use curses")).toBe(
      "snake.py",
    );
  });
  it.each([
    "fix the bug in snake.py",
    "create snake.py and add a score",
    "create snake.py on my Desktop",
    "create src/snake.py",
    "create ~/snake.py",
    "create snake.py and README.md",
    "how do I write snake.py?",
    "build me a snake game",
  ])("leaves this to the model: %s", (t) =>
    expect(requestedNewFile(t)).toBeNull(),
  );
});

describe("pastedNewFile", () => {
  const ask = "create a file called snake.py";
  it("is the file when its whole contents are in the reply", () => {
    expect(pastedNewFile(`Here:\n${PY}\nEnjoy`, ask)).toEqual({
      path: "snake.py",
      content: "import curses\ndef main():\n    pass\nmain()\n",
    });
  });
  it("is nothing for a cut-off, wrong-type or second block", () => {
    expect(pastedNewFile(PY.replace(/\n```$/, ""), ask)).toBeNull();
    expect(pastedNewFile(PY.replace("python", "html"), ask)).toBeNull();
    expect(pastedNewFile(`${PY}\n${PY}`, ask)).toBeNull();
  });
});

describe("unsavedCodeNote", () => {
  const ask = "create a file called snake.py";
  it("says why nothing was written and offers the one block", () => {
    const n = unsavedCodeNote({ reply: PY, userText: ask, mode: "agent-off" });
    expect(n?.message).toMatch(/Agent mode is off/);
    expect(n?.filename).toBe("snake.py");
    expect(n?.code).toContain("import curses");
  });
  it("points at the blocks when there are several", () => {
    const n = unsavedCodeNote({
      reply: `${PY}\n${PY}`,
      userText: ask,
      mode: "agent",
    });
    expect(n?.code).toBeNull();
    expect(n?.message).toMatch(/Use Save on a code block/);
  });
  it("says so when an agent only talked about the file", () => {
    const n = unsavedCodeNote({ reply: "Done.", userText: ask, mode: "agent" });
    expect(n).toMatchObject({ message: "No file was written.", code: null });
    const stopped = "[The run stopped. No file was written. Try again.]";
    expect(
      unsavedCodeNote({ reply: stopped, userText: ask, mode: "agent" }),
    ).toBeNull();
  });
  it("stays quiet without code or without a request for a file", () => {
    expect(
      unsavedCodeNote({ reply: "Done.", userText: ask, mode: "agent-off" }),
    ).toBeNull();
    expect(
      unsavedCodeNote({ reply: PY, userText: "explain curses", mode: "agent" }),
    ).toBeNull();
  });
});
