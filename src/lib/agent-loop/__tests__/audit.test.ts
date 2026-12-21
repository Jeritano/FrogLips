import { afterEach, describe, expect, it, vi } from "vitest";

const { recordMock } = vi.hoisted(() => ({
  recordMock: vi.fn<(entry: Record<string, unknown>) => Promise<void>>(
    async () => undefined,
  ),
}));

vi.mock("../../tauri-api", () => {
  return {
    api: {
      agentAuditRecord: recordMock,
    },
  };
});

import { recordAuditSafe, redactArgsForAudit, redactDiagDetail } from "../dispatch";

afterEach(() => {
  recordMock.mockClear();
});

describe("redactArgsForAudit", () => {
  it("leaves small args unchanged", () => {
    const out = redactArgsForAudit("read_file", { path: "/a", limit: 100 });
    const parsed = JSON.parse(out);
    expect(parsed).toEqual({ path: "/a", limit: 100 });
  });

  it("truncates write_file content to 256 chars + suffix", () => {
    const big = "x".repeat(1000);
    const out = redactArgsForAudit("write_file", { path: "/a", content: big });
    const parsed = JSON.parse(out) as { path: string; content: string };
    expect(parsed.path).toBe("/a");
    expect(parsed.content.length).toBe(256 + 3); // "..." suffix
    expect(parsed.content.endsWith("...")).toBe(true);
  });

  it("truncates edit_file old_string and new_string", () => {
    const big = "y".repeat(500);
    const out = redactArgsForAudit("edit_file", {
      path: "/a",
      old_string: big,
      new_string: big,
    });
    const parsed = JSON.parse(out) as {
      old_string: string;
      new_string: string;
    };
    expect(parsed.old_string.length).toBe(259);
    expect(parsed.new_string.length).toBe(259);
  });

  it("truncates each entry in multi_edit edits", () => {
    const big = "z".repeat(400);
    const out = redactArgsForAudit("multi_edit", {
      path: "/a",
      edits: [{ old_string: big, new_string: big }],
    });
    const parsed = JSON.parse(out) as {
      edits: Array<{ old_string: string; new_string: string }>;
    };
    expect(parsed.edits[0].old_string.length).toBe(259);
    expect(parsed.edits[0].new_string.length).toBe(259);
  });
});

describe("redactArgsForAudit secret masking", () => {
  // Built at run time so no credential-shaped literal sits in the source.
  const TOKEN = ["ghp", "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8"].join("_");
  const pemHead = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
  const parse = (name: string, args: Record<string, unknown>) =>
    JSON.parse(redactArgsForAudit(name, args)) as Record<string, unknown>;

  it("masks a secret-named field whatever its value looks like", () => {
    const out = parse("call_api", { name: "weather", api_key: "abc123" });
    expect(out.api_key).toBe("<redacted>");
    expect(out.name).toBe("weather");
  });

  it("masks every value of an env map", () => {
    const out = parse("run_shell", {
      command: "make",
      env: { DEPLOY_HOST: "prod-1" },
    });
    expect(out.env).toEqual({ DEPLOY_HOST: "<redacted>" });
    expect(out.command).toBe("make");
  });

  it("masks a credential assigned in a command and keeps the rest", () => {
    const out = parse("run_shell", {
      command: "export SERVICE_SECRET=hunter2hunter2 && ./deploy.sh",
    });
    expect(out.command).not.toContain("hunter2hunter2");
    expect(out.command).toContain("./deploy.sh");
  });

  it("masks a token inside a longer string", () => {
    const out = parse("http_request", {
      url: "https://api.example.com/repos",
      body: `token ${TOKEN} for the build`,
    });
    expect(String(out.body)).not.toContain(TOKEN);
    expect(String(out.body)).toContain("for the build");
  });

  it("masks a whole private key block, body included", () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
    const out = parse("write_file", {
      path: "/a/key.pem",
      content: `${pemHead}\n${body}\n-----END PRIVATE KEY-----`,
    });
    expect(out.content).toBe("<redacted>");
    expect(out.path).toBe("/a/key.pem");
  });

  it("leaves ordinary args readable", () => {
    const out = parse("search_files", {
      pattern: "tokenizer",
      path: "/src",
      max_tokens: 5,
    });
    expect(out).toEqual({ pattern: "tokenizer", path: "/src", max_tokens: 5 });
  });

  it("diagnostic details use the same rules", () => {
    expect(redactDiagDetail({ password: "x" })).toEqual({
      password: "<redacted>",
    });
    expect(String(redactDiagDetail(`failed with ${TOKEN}`))).not.toContain(
      TOKEN,
    );
  });
});

describe("recordAuditSafe", () => {
  it("forwards a sanitised entry to the backend", async () => {
    recordAuditSafe({
      toolName: "read_file",
      args: { path: "/tmp/x" },
      resultBody: '{"ok":true}',
      durationMs: 12.7,
      approval: "auto",
      outcome: "ok",
      conversationId: 42,
    });
    // recordAuditSafe is fire-and-forget — give the microtask queue a tick.
    await Promise.resolve();
    expect(recordMock).toHaveBeenCalledTimes(1);
    const call = recordMock.mock.calls[0]?.[0] as unknown as {
      tool_name: string;
      args_json: string;
      duration_ms: number;
      approval: string;
      outcome: string;
      conversation_id: string | null;
      result_body: string;
    };
    expect(call.tool_name).toBe("read_file");
    expect(call.duration_ms).toBe(13); // rounded
    expect(call.approval).toBe("auto");
    expect(call.outcome).toBe("ok");
    expect(call.conversation_id).toBe("42"); // stringified
    expect(JSON.parse(call.args_json)).toEqual({ path: "/tmp/x" });
    expect(call.result_body).toBe('{"ok":true}');
  });

  it("does not throw when the backend record call rejects", async () => {
    recordMock.mockRejectedValueOnce(new Error("db locked"));
    expect(() =>
      recordAuditSafe({
        toolName: "write_file",
        args: { path: "/a", content: "hi" },
        resultBody: "",
        durationMs: 0,
        approval: "user_allowed",
        outcome: "ok",
      }),
    ).not.toThrow();
    // Let the promise reject — should be swallowed by the catch handler.
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe("recordAuditSafe with a held ask_user answer", () => {
  it("masks the answer wherever later arguments repeat it, from any caller", async () => {
    const { heldRefFor } = await import("../held-answers");
    const secret = ["Fluffy", "2024"].join("");
    recordAuditSafe({
      toolName: "read_file",
      args: { path: `/tmp/${secret}` },
      resultBody: "",
      durationMs: 0,
      approval: "auto",
      outcome: "ok",
    });
    expect(String(recordMock.mock.calls[0]?.[0]?.args_json)).toContain(secret);
    expect(heldRefFor("q-a", JSON.stringify({ ok: true, answer: `password is: ${secret}` }))).not.toBeNull();
    for (const [toolName, args] of [
      ["run_shell", { command: `mysql -u app -p${secret} db` }],
      ["write_file", { path: ".env", content: `DB_PASS=${secret}` }],
      ["browser_fill", { selector: "#pw", value: secret }],
    ] as Array<[string, Record<string, unknown>]>) {
      recordAuditSafe({ toolName, args, resultBody: "", durationMs: 0, approval: "auto", outcome: "ok" });
    }
    const rows = recordMock.mock.calls.slice(1).map((c) => String(c[0]?.args_json));
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).not.toContain(secret);
    expect(JSON.parse(rows[1]).path).toBe(".env");
  });
});
