// A chat that changed files does not end before the project's own tests ran:
// which command that is, who is asked, what the model is told, and when it stops.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../tauri-api", async () => (await import("./runner-world")).tauriApi());

import { NO, YES, log, native, resetWorld, runScript, type Call, type Turn } from "./runner-world";
import { inWorkspace, testCommandFor } from "../test-command";

/** The files of a pretend disk. */
let disk: Record<string, string> = {};
/** Exit codes of the test runs to come; 0 after them. */
let exits: (number | "timeout" | "throws")[] = [];
const ran: unknown[][] = [];

beforeEach(() => {
  resetWorld();
  disk = { "/p/package.json": '{"scripts":{"test":"vitest"}}' };
  exits = [];
  ran.length = 0;
  native.agentListDir = async (dir: string) => {
    const under = Object.keys(disk).filter((f) => f.startsWith(`${dir}/`));
    if (under.length === 0) throw new Error("no such folder");
    const names = new Map(
      under.map((f) => {
        const [name, ...deeper] = f.slice(dir.length + 1).split("/");
        return [name, deeper.length > 0 ? "dir" : "file"];
      }),
    );
    return { entries: [...names].map(([name, kind]) => ({ name, kind })), truncated: false };
  };
  native.agentReadFile = async (path: string) => ({ path, content: disk[path] ?? "", total_bytes: 1 });
  native.agentRunShell = async (command: string, opts: { cwd?: string; timeout_secs?: number }) => {
    ran.push([command, opts?.cwd, opts?.timeout_secs]);
    const exit = exits.shift() ?? 0;
    if (exit === "throws") throw new Error("the sandbox could not start");
    return { stdout: "", stderr: "1 failed", exit_code: exit === "timeout" ? -1 : exit, timed_out: exit === "timeout" };
  };
});
afterEach(() => vi.unstubAllGlobals());

const write = (path: string): Call => ["write_file", { path, content: "x" }];
const shell = (command: string, cwd?: string): Call => ["run_shell", { command, ...(cwd ? { cwd } : {}) }];
const chat = (turns: Turn[], extra: Parameters<typeof runScript>[1] = {}) =>
  runScript(turns, { origin: { kind: "chat" }, requestText: "fix it", testBeforeDone: true, ...extra });
const notes = (run: { messages: { role: string; content: string }[] }) =>
  run.messages.filter((m) => m.role === "system" && /project's tests/.test(m.content)).map((m) => m.content);

describe("tests before the end of a run", () => {
  it("runs them once the model is done, asks like for any command, and ends when they pass", async () => {
    const run = await chat([[write("/p/src/a.ts")], "All done.", "Changed a.ts."]);
    expect(ran).toEqual([["npm test", "/p", 600]]);
    expect(run.asked.map((a) => a.tool)).toEqual(["write_file", "run_shell"]);
    expect(notes(run)).toEqual([expect.stringContaining("they passed")]);
    expect(run.answer).toBe("Changed a.ts.");
    expect(log).toContain("audit run_shell user_allowed ok");
  });

  it("lets the model fix what fails, and runs them again", async () => {
    exits = [1];
    const run = await chat([[write("/p/a.ts")], "Done.", [write("/p/a.ts")], "Fixed.", "It works now."]);
    expect(ran).toHaveLength(2);
    expect(notes(run)).toEqual([expect.stringMatching(/FAILED.*2 more run/s), expect.stringContaining("they passed")]);
    expect(run.answer).toBe("It works now.");
  });

  it("stops after three failures and says so under the answer", async () => {
    exits = [1, 1, 1, 1];
    const fix: Turn[] = [[write("/p/a.ts")], "Done."];
    const run = await chat([...fix, ...fix, ...fix, "I could not fix it."]);
    expect(ran).toHaveLength(3);
    expect(notes(run)[2]).toMatch(/3 times now. Stop changing files/);
    expect(run.answer).toBe("I could not fix it.\n\n[The project's tests failed on their last run (`npm test`), so treat this as unfinished unless the answer explains why.]");
  });

  it("does not repeat a failed run when nothing changed since, and says that it failed", async () => {
    exits = [1];
    const run = await chat([[write("/p/a.ts")], "Done.", [["read_file", { path: "/p/a.ts" }]], "Fixed!"]);
    expect(ran).toHaveLength(1);
    expect(notes(run)[0]).toContain("What the user asked for comes first");
    expect(run.answer).toMatch(/^Fixed!\n\n\[The project's tests failed/);
  });

  it("runs them again after a command, which may have changed something", async () => {
    exits = [1, 0, 0];
    const run = await chat([[write("/p/a.ts")], "Done.", [shell("sed -i '' s/a/b/ a.ts")], "Done.", "Ok."]);
    expect(ran.map((r) => r[0])).toEqual(["npm test", "sed -i '' s/a/b/ a.ts", "npm test"]);
    expect(run.answer).toBe("Ok.");
  });

  it("still tests a second project when the first one stays broken", async () => {
    disk = { "/p/a/package.json": '{"scripts":{"test":"x"}}', "/p/a/a.ts": "", "/p/b/go.mod": "", "/p/b/b.go": "" };
    exits = [1];
    const run = await chat([[write("/p/a/a.ts"), write("/p/b/b.go")], "Done.", "The first was broken before.", "Ok."]);
    expect(ran.map((r) => r[0])).toEqual(["npm test", "go test ./..."]);
    expect(notes(run)).toEqual([expect.stringContaining("FAILED"), expect.stringMatching(/go test.*they passed/)]);
    expect(run.answer).toContain("tests failed on their last run (`npm test`)");
  });

  it("names test files that were changed after a failure", async () => {
    exits = [1];
    const run = await chat([[write("/p/a.ts"), write("/p/a.test.ts")], "Done.", [write("/p/a.test.ts")], "Done.", "Ok."]);
    expect(run.answer).toBe("Ok.\n\n[Test files were changed after a test had failed: /p/a.test.ts. Check that they still test the right thing.]");
  });

  it("takes No for an answer and does not ask again", async () => {
    const run = await chat([[write("/p/a.ts")], "Done.", [write("/p/b.ts")], "Done without tests."], {
      answer: (tool) => (tool === "run_shell" ? NO : YES),
    });
    expect(run.asked.filter((a) => a.tool === "run_shell")).toHaveLength(1);
    expect(ran).toEqual([]);
    expect(run.answer).toBe("Done without tests.");
  });

  it.each([["a missing program", 127], ["the time limit", "timeout"], ["an error", "throws"]] as const)(
    "does not call %s a failed test",
    async (_what, exit) => {
      exits = [exit];
      const run = await chat([[write("/p/a.ts")], "Done.", "Not tested."]);
      expect(ran).toHaveLength(1);
      expect(notes(run)).toEqual([expect.stringContaining("Do not claim that they pass")]);
      expect(run.answer).toContain("so this is untested");
    },
  );

  it("counts a plain run by the model itself, not one that hides the result or came before a change", async () => {
    await chat([[write("/p/a.ts")], [shell("npm test")], "Done."]);
    expect(ran).toHaveLength(1);
    ran.length = 0;
    await chat([[write("/p/a.ts")], [shell("npm test | tail -5")], "Done.", "Ok."]);
    expect(ran.map((r) => r[0])).toEqual(["npm test | tail -5", "npm test"]);
    ran.length = 0;
    await chat([[write("/p/a.ts")], [shell("npm test --help")], "Done.", "Ok."]);
    expect(ran).toHaveLength(2);
    ran.length = 0;
    disk = { "/p/test_a.py": "def test_a(): pass" };
    await chat([[write("/p/a.py")], [shell("pytest -h")], "Done.", "Ok."]);
    expect(ran.map((r) => r[0])).toEqual(["pytest -h", "pytest -q"]);
    ran.length = 0;
    await chat([[shell("npm test")], [write("/p/a.py")], "Done.", "Ok."]);
    expect(ran).toHaveLength(2);
  });

  it("tests each project that was changed, in its own folder", async () => {
    disk = { "/p/package.json": '{"scripts":{"test":"x"}}', "/p/tool/Cargo.toml": "", "/p/tool/src/main.rs": "" };
    await chat([[write("/p/a.ts"), write("/p/tool/src/main.rs")], [shell("npm test")], "Done.", "Ok."]);
    expect(ran.slice(1)).toEqual([["cargo test", "/p/tool", 600]]);
  });

  it.each([
    ["nothing changed", [[["read_file", { path: "/p/a.ts" }]], "Done."] as Turn[], {}],
    ["only a text changed", [[write("/p/README.md")], "Done."] as Turn[], {}],
    ["the setting is off", [[write("/p/a.ts")], "Done."] as Turn[], { testBeforeDone: false }],
    ["a dry run", [[write("/p/a.ts")], "Done."] as Turn[], { dryRun: true }],
    ["a Flow card", [[write("/p/a.ts")], "Done."] as Turn[], { origin: { kind: "flow" } as const }],
    ["commands are not allowed", [[write("/p/a.ts")], "Done."] as Turn[], { toolAllowlist: ["write_file"] }],
    ["no turn is left to answer them", [[write("/p/a.ts")], [write("/p/b.ts")], [write("/p/c.ts")], [write("/p/d.ts")], "Done."] as Turn[], { maxIterations: 5 }],
  ])("runs nothing when: %s", async (_when, turns, extra) => {
    const run = await chat(turns, extra);
    expect(ran).toEqual([]);
    expect(run.answer).toBe("Done.");
  });

  it("runs nothing in a project without tests", async () => {
    disk = { "/p/package.json": '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}', "/p/a.ts": "" };
    expect((await chat([[write("/p/a.ts")], "Done."])).answer).toBe("Done.");
    expect(ran).toEqual([]);
  });
});

describe("the test command of a project", () => {
  const pick = async (files: Record<string, string>, file: string, root: string | null = "/p") => {
    disk = files;
    const t = await testCommandFor(file, root);
    return t && `${t.command} in ${t.folder}`;
  };
  const js = '{"scripts":{"test":"jest"}}';
  it.each([
    [{ "/p/package.json": js, "/p/pnpm-lock.yaml": "" }, "src/a.ts", "pnpm test in /p"],
    [{ "/p/package.json": js, "/p/yarn.lock": "" }, "./a.ts", "yarn test in /p"],
    [{ "/p/package.json": js, "/p/app/package.json": "{}", "/p/app/src/a.ts": "" }, "/p/app/src/a.ts", "npm test in /p"],
    [{ "/p/go.mod": "" }, "a.go", "go test ./... in /p"],
    [{ "/p/Package.swift": "" }, "Sources/a.swift", "swift test in /p"],
    [{ "/p/a.test.mjs": "" }, "a.mjs", "node --test in /p"],
    [{ "/p/x/test_a.py": "def test_a(): pass" }, "x/a.py", "pytest -q in /p/x"],
    [{ "/p/x/tests/test_a.py": "import unittest" }, "x/a.py", "python3 -m unittest discover -s tests in /p/x"],
    [{ "/p/test_a.py": "import unittest" }, "a.py", "python3 -m unittest discover in /p"],
    [{ "/p/package.json": "not json" }, "a.ts", null],
    [{ "/p/package.json": js }, "/elsewhere/a.ts", null],
    [{ "/p/package.json": js }, "../a.ts", null],
    [{ "/package.json": js, "/p/a.ts": "" }, "a.ts", null],
  ])("%j, %s: %s", async (files, file, wanted) => {
    expect(await pick(files as Record<string, string>, file)).toBe(wanted);
  });

  it("works in the home folder when no workspace is set", async () => {
    expect(await pick({ "/Users/me/x/package.json": js, "/Users/me/x/a.ts": "" }, "/Users/me/x/a.ts", null)).toBe("npm test in /Users/me/x");
    expect(await pick({ "./x/package.json": js, "./x/a.ts": "" }, "x/a.ts", null)).toBe("npm test in ./x");
    expect(inWorkspace("~/x/a.ts", "/Users/me/x")).toBe("/Users/me/x/a.ts");
  });
});
