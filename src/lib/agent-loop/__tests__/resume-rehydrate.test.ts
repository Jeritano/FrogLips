import { describe, expect, it } from "vitest";
import type { CheckpointTurn } from "../../tauri-api";
import type { Message } from "../../../types";
import { checkpointTurnsFrom, rehydrateCheckpointTurns } from "../runner";

/**
 * RESUME: `rehydrateCheckpointTurns` is the inverse of `checkpointTurnsFrom` —
 * it reconstructs runner `Message`s from the durable checkpoint shadow so an
 * interrupted run can continue. These cover the round-trip: a plain assistant
 * turn, an assistant-with-tool-calls JSON envelope, and a tool-result turn.
 */
describe("rehydrateCheckpointTurns", () => {
  const CONV = 7;

  it("rehydrates a plain assistant turn as text", () => {
    const turns: CheckpointTurn[] = [
      { turn_index: 0, role: "assistant", content: "thinking out loud" },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("assistant");
    expect(out[0].content).toBe("thinking out loud");
    expect(out[0].tool_calls).toBeUndefined();
    expect(out[0].conversation_id).toBe(CONV);
  });

  it("decodes the {content,tool_calls} envelope back into tool_calls", () => {
    const envelope = JSON.stringify({
      content: "let me read it",
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "read_file", arguments: { path: "a.txt" } },
        },
      ],
    });
    const turns: CheckpointTurn[] = [
      { turn_index: 0, role: "assistant", content: envelope, model: "m" },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out[0].content).toBe("let me read it");
    expect(out[0].tool_calls).toHaveLength(1);
    expect(out[0].tool_calls?.[0].id).toBe("c1");
    expect(out[0].tool_calls?.[0].function.name).toBe("read_file");
    expect(out[0].model).toBe("m");
  });

  it("rehydrates a tool-result turn with its call id + name", () => {
    const turns: CheckpointTurn[] = [
      {
        turn_index: 1,
        role: "tool",
        content: '{"ok":true}',
        tool_call_id: "c1",
        tool_name: "read_file",
      },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out[0].role).toBe("tool");
    expect(out[0].tool_call_id).toBe("c1");
    expect(out[0].tool_name).toBe("read_file");
    expect(out[0].content).toBe('{"ok":true}');
  });

  it("sorts by turn_index and ignores non-agent roles", () => {
    const turns: CheckpointTurn[] = [
      { turn_index: 2, role: "assistant", content: "second" },
      { turn_index: 0, role: "assistant", content: "first" },
      // A stray system/user turn (shouldn't be in a checkpoint, but be safe).
      { turn_index: 1, role: "user", content: "ignored" },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out.map((m) => m.content)).toEqual(["first", "second"]);
  });

  it("degrades a corrupt envelope to plain text rather than throwing", () => {
    const turns: CheckpointTurn[] = [
      { turn_index: 0, role: "assistant", content: "{not valid json" },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out[0].content).toBe("{not valid json");
    expect(out[0].tool_calls).toBeUndefined();
  });

  it("a round-trip pair survives stripUnpairedToolCalls (paired)", () => {
    // An assistant call + its matching tool result is a healthy pair.
    const turns: CheckpointTurn[] = [
      {
        turn_index: 0,
        role: "assistant",
        content: JSON.stringify({
          content: "",
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "read_file", arguments: {} },
            },
          ],
        }),
      },
      {
        turn_index: 1,
        role: "tool",
        content: '{"ok":true}',
        tool_call_id: "c1",
        tool_name: "read_file",
      },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out).toHaveLength(2);
    expect(out[0].tool_calls?.[0].id).toBe(out[1].tool_call_id);
  });
});

describe("checkpointed ask_user answers", () => {
  const CONV = 3;
  // Built at run time so no credential-shaped literal sits in the source.
  const KEY = ["sk", "proj", "A1b2C3d4E5f6G7h8J9k0L1m2"].join("-");

  function answerTurn(id: string, answer: string): Message[] {
    return [
      {
        conversation_id: CONV,
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id,
            type: "function",
            function: { name: "ask_user", arguments: { question: "Which?" } },
          },
        ],
      },
      {
        conversation_id: CONV,
        role: "tool",
        content: JSON.stringify({ ok: true, answer }),
        tool_call_id: id,
        tool_name: "ask_user",
      },
    ];
  }

  it("stores a key-like answer masked", () => {
    const turns = checkpointTurnsFrom(answerTurn("q1", `use ${KEY}`));
    const tool = turns.find((t) => t.role === "tool")!;
    expect(tool.content).not.toContain(KEY);
    const body = JSON.parse(tool.content);
    expect(body.withheld).toBe(true);
    expect(typeof body.held_ref).toBe("string");
  });

  it("gives the real answer back on a resume in the same session", () => {
    const msgs = answerTurn("q2", KEY);
    const turns = checkpointTurnsFrom(msgs);
    // Re-checkpointing the same turn keeps the same masked row.
    expect(checkpointTurnsFrom(msgs)).toEqual(turns);
    const out = rehydrateCheckpointTurns(turns, CONV);
    const tool = out.find((m) => m.role === "tool")!;
    expect(JSON.parse(tool.content).answer).toBe(KEY);
  });

  it("keeps the masked copy when the held answer is not for this call", () => {
    const turns = checkpointTurnsFrom(answerTurn("q3", KEY));
    const moved = turns.map((t) =>
      t.role === "tool" ? { ...t, tool_call_id: "other" } : t,
    );
    const tool = rehydrateCheckpointTurns(moved, CONV).find(
      (m) => m.role === "tool",
    )!;
    expect(tool.content).not.toContain(KEY);
    expect(JSON.parse(tool.content).withheld).toBe(true);
  });

  it("keeps the masked copy after a restart", () => {
    const masked = JSON.stringify({
      ok: true,
      answer: "<withheld>",
      withheld: true,
      held_ref: "held-000000000000000000000000",
    });
    const tool = rehydrateCheckpointTurns(
      [
        {
          turn_index: 1,
          role: "tool",
          content: masked,
          tool_call_id: "q4",
          tool_name: "ask_user",
        },
      ],
      CONV,
    )[0];
    expect(tool.content).toBe(masked);
  });

  it("stores an ordinary answer as typed", () => {
    const turns = checkpointTurnsFrom(answerTurn("q5", "the blue one, please"));
    const tool = turns.find((t) => t.role === "tool")!;
    expect(JSON.parse(tool.content)).toEqual({
      ok: true,
      answer: "the blue one, please",
    });
  });

  it("leaves other tools' results alone", () => {
    const turns = checkpointTurnsFrom([
      {
        conversation_id: CONV,
        role: "tool",
        content: JSON.stringify({ ok: true, content: KEY }),
        tool_call_id: "r1",
        tool_name: "read_file",
      },
    ]);
    expect(turns[0].content).toContain(KEY);
  });

  function usedLater(id: string, answer: string, secret: string): Message[] {
    return [
      ...answerTurn(id, answer),
      {
        conversation_id: CONV,
        role: "assistant",
        content: `Using ${secret} now.`,
        tool_calls: [
          {
            id: `${id}-use`,
            type: "function",
            function: {
              name: "http_request",
              arguments: JSON.stringify({
                url: "https://api.example/x",
                headers: { Authorization: `Bearer ${secret}` },
              }),
            },
          },
          {
            id: `${id}-env`,
            type: "function",
            function: { name: "run_shell", arguments: { command: `export T=${secret}` } },
          },
        ],
      },
      {
        conversation_id: CONV,
        role: "tool",
        content: JSON.stringify({ ok: true, stdout: `token=${secret}` }),
        tool_call_id: `${id}-env`,
        tool_name: "run_shell",
      },
    ];
  }

  it("hides the answer where a later call or result repeats it", () => {
    const turns = checkpointTurnsFrom(usedLater("q6", `the key is ${KEY}`, KEY));
    for (const t of turns) expect(t.content).not.toContain(KEY);
    // The stored envelope stays valid and readable.
    const env = JSON.parse(turns[2].content);
    expect(JSON.parse(env.tool_calls[0].function.arguments).url).toBe("https://api.example/x");
  });

  it("puts the answer back into later turns on a resume in the same session", () => {
    const msgs = usedLater("q7", KEY, KEY);
    const out = rehydrateCheckpointTurns(checkpointTurnsFrom(msgs), CONV);
    const asst = out[2];
    expect(asst.content).toBe(`Using ${KEY} now.`);
    expect(asst.tool_calls).toEqual(msgs[2].tool_calls);
    expect(out[3].content).toBe(msgs[3].content);
  });

  it("hides a secret holding quote characters in JSON-encoded arguments", () => {
    const secret = 'pa"ss\\w0rd-9f8e7d6c5b4a';
    const msgs = usedLater("q8", `password: ${secret}`, secret);
    const turns = checkpointTurnsFrom(msgs);
    for (const t of turns) {
      expect(t.content).not.toContain(secret);
      expect(t.content).not.toContain(JSON.stringify(secret).slice(1, -1));
    }
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out[2].tool_calls).toEqual(msgs[2].tool_calls);
  });

  it("leaves later turns alone when the answer was ordinary", () => {
    const msgs = usedLater("q9", "the blue one, please", "blue");
    const turns = checkpointTurnsFrom(msgs);
    expect(turns[2].content).toContain("Bearer blue");
  });
});

describe("checkpointed answers in other spellings", () => {
  const CONV = 9;
  let n = 0;

  /** An answer, then one call per `args` entry, then a result echoing `result`. */
  function run(answer: string, calls: Array<[string, Record<string, unknown> | string]>, result = "done"): Message[] {
    const id = `s${++n}`;
    return [
      {
        conversation_id: CONV,
        role: "assistant",
        content: "",
        tool_calls: [{ id, type: "function", function: { name: "ask_user", arguments: { question: "?" } } }],
      },
      {
        conversation_id: CONV,
        role: "tool",
        content: JSON.stringify({ ok: true, answer }),
        tool_call_id: id,
        tool_name: "ask_user",
      },
      {
        conversation_id: CONV,
        role: "assistant",
        content: "",
        tool_calls: calls.map(([name, args], i) => ({
          id: `${id}-${i}`,
          type: "function" as const,
          function: { name, arguments: args },
        })),
      },
      {
        conversation_id: CONV,
        role: "tool",
        content: result,
        tool_call_id: `${id}-0`,
        tool_name: calls[0][0],
      },
    ];
  }

  const stored = (msgs: Message[]) => checkpointTurnsFrom(msgs).map((t) => t.content).join("\n");
  const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

  function expectRoundTrip(msgs: Message[]) {
    const out = rehydrateCheckpointTurns(checkpointTurnsFrom(msgs), CONV);
    expect(out[2].tool_calls).toEqual(msgs[2].tool_calls);
    expect(out[3].content).toBe(msgs[3].content);
  }

  it("hides a password sent as Basic auth, in arguments and in a shell command", () => {
    const secret = ["Tr0ub4", "dor-zq"].join("");
    const basic = `Basic ${b64(`alice:${secret}`)}`;
    const msgs = run(`password is ${secret}`, [
      ["http_request", JSON.stringify({ url: "https://a.example", headers: { Authorization: basic } })],
      ["http_request", { url: "https://a.example", headers: { authorization: basic } }],
      ["run_shell", { command: `curl -H "Authorization: ${basic}" https://a.example` }],
    ]);
    const text = stored(msgs);
    expect(text).not.toContain(b64(`alice:${secret}`));
    // Re-checkpointing the same turns writes the same rows.
    expect(checkpointTurnsFrom(msgs)).toEqual(checkpointTurnsFrom(msgs));
    expect(text).not.toContain(secret);
    for (const off of ["", "a", "ab"]) {
      // No base64 run in the stored text decodes to the password.
      for (const run of text.match(/[A-Za-z0-9+/=]{8,}/g) ?? []) {
        let decoded = "";
        try {
          decoded = atob(off ? run.slice(0, run.length - (run.length % 4)) : run);
        } catch {
          continue;
        }
        expect(decoded).not.toContain(secret.slice(1, -1));
      }
    }
    expectRoundTrip(msgs);
  });

  it("hides a short password's Basic auth header by its name", () => {
    const secret = "pw9!";
    const basic = `Basic ${b64(`bob:${secret}`)}`;
    const msgs = run(`password: ${secret}`, [
      ["http_request", JSON.stringify({ url: "https://a.example", headers: { Authorization: basic } })],
    ]);
    expect(stored(msgs)).not.toContain(b64(`bob:${secret}`));
    expectRoundTrip(msgs);
  });

  it("hides a percent-encoded password in a URL", () => {
    const secret = ["p@ss/", "w0rd+Xy12"].join("");
    const lowerHex = encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase());
    const msgs = run(
      `password: ${secret}`,
      [["web_fetch", { url: `https://a.example/login?pw=${encodeURIComponent(secret)}` }]],
      `fetched https://a.example/login?pw=${lowerHex}`,
    );
    const text = stored(msgs);
    expect(text).not.toContain(encodeURIComponent(secret));
    expect(text).not.toContain(lowerHex);
    expectRoundTrip(msgs);
  });

  it("hides a password written with shell quoting", () => {
    const secret = ["it's-", "Secr3t99"].join("");
    const quoted = secret.replace(/'/g, "'\\''");
    const msgs = run(`password is ${secret}`, [
      ["run_shell", { command: `mysql -u app -p'${quoted}' db` }],
    ]);
    const text = stored(msgs);
    expect(text).not.toContain("s-Secr3t99");
    expectRoundTrip(msgs);
  });

  it("hides a password inside JSON file content passed as JSON arguments", () => {
    const secret = ['pa"ss', "-W0rd-77"].join("");
    const content = JSON.stringify({ db: { password: secret } }, null, 2);
    const msgs = run(`password: ${secret}`, [
      ["write_file", JSON.stringify({ path: "cfg.json", content })],
    ]);
    const text = stored(msgs);
    expect(text).not.toContain("ss-W0rd-77");
    expectRoundTrip(msgs);
  });

  it("keeps arguments valid JSON when a numeric answer is a JSON number", () => {
    const msgs = run("482913", [
      ["read_file", '{"path":"a","limit":482913,"offset":4829130}'],
    ], '{"ok":true,"code":482913,"size":14829131}');
    const turns = checkpointTurnsFrom(msgs);
    const env = JSON.parse(turns[2].content);
    const args = JSON.parse(env.tool_calls[0].function.arguments);
    expect(args.path).toBe("a");
    expect(String(args.limit)).not.toContain("482913");
    // A longer number that only contains the code is left alone.
    expect(args.offset).toBe(4829130);
    const result = JSON.parse(turns[3].content);
    expect(String(result.code)).not.toContain("482913");
    expect(result.size).toBe(14829131);
    expectRoundTrip(msgs);
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(JSON.parse(out[2].tool_calls![0].function.arguments as string).limit).toBe(482913);
  });

  it("hides a numeric answer passed as a number in object arguments", () => {
    const msgs = run("771204", [["browser_fill", { selector: "#otp", value: 771204 }]]);
    const env = JSON.parse(checkpointTurnsFrom(msgs)[2].content);
    expect(JSON.stringify(env)).not.toContain("771204");
    expectRoundTrip(msgs);
  });

  it("does not hide host names or ordinary words from the answer", () => {
    const secret = ["hunter", "22x"].join("");
    const msgs = run(
      `password is ${secret} on build01.example.com`,
      [["run_shell", { command: `ssh deploy@build01.example.com 'echo ${secret}'` }]],
      "Connected to build01.example.com",
    );
    const turns = checkpointTurnsFrom(msgs);
    const text = turns.map((t) => t.content).join("\n");
    expect(text).not.toContain(secret);
    expect(turns[2].content).toContain("deploy@build01.example.com");
    expect(turns[3].content).toBe("Connected to build01.example.com");
    expectRoundTrip(msgs);
  });

  it("holds the value after a phrase written with both 'is' and ':'", () => {
    const secret = ["Fluffy", "2024"].join("");
    for (const answer of [`password is: ${secret}`, `My password : '${secret}'`, `the password is: "${secret}".`]) {
      const msgs = run(answer, [["run_shell", { command: `mysql -u app -p${secret} db` }]]);
      expect(stored(msgs)).not.toContain(secret);
      expectRoundTrip(msgs);
    }
  });

  it("hides a password in other URL encoders' spellings", () => {
    const a = ["S3cure!", "Pass#2024"].join("");
    const b = ["p@ss/", "w0rd+Xy12"].join("");
    const strict = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const cases: Array<[string, string]> = [
      [a, strict(a)], // curl, RFC 3986
      [a, new URLSearchParams({ pw: a }).toString().slice(3)], // HTML form encoding
      [b, strict(b).replace(/%2F/g, "/")], // Python quote
      [a, strict(a).replace(/%[0-9A-F]{2}/g, (h) => (h === "%21" ? "%21" : h.toLowerCase()))], // mixed case
      [a, encodeURIComponent(encodeURIComponent(a))], // encoded twice
    ];
    for (const [secret, enc] of cases) {
      expect(enc).not.toContain(secret);
      const msgs = run(`password: ${secret}`, [["web_fetch", { url: `https://a.example/login?u=x&pw=${enc}` }]], `fetched pw=${enc}`);
      const text = stored(msgs);
      expect(text).not.toContain(enc);
      expect(text).toContain("https://a.example/login?u=x&pw=");
      expectRoundTrip(msgs);
    }
  });

  it("hides the answer where a later ordinary ask_user answer repeats it", () => {
    const secret = ["Fluffy", "2024x"].join("");
    const msgs = run(`password is ${secret}`, [["run_shell", { command: "true" }]]);
    msgs.push(
      {
        conversation_id: CONV,
        role: "assistant",
        content: "",
        tool_calls: [{ id: "later-q", type: "function", function: { name: "ask_user", arguments: { question: "Staging?" } } }],
      },
      {
        conversation_id: CONV,
        role: "tool",
        content: JSON.stringify({ ok: true, answer: `yes use ${secret} for staging too` }),
        tool_call_id: "later-q",
        tool_name: "ask_user",
      },
    );
    const turns = checkpointTurnsFrom(msgs);
    expect(turns.map((t) => t.content).join("\n")).not.toContain(secret);
    expect(JSON.parse(turns[5].content).answer).toMatch(/^yes use <withheld/);
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out[5].content).toBe(msgs[5].content);
  });

  it("hides a code typed with a dash where it is used as plain digits", () => {
    for (const answer of ["123-456", "123 456"]) {
      const msgs = run(answer, [["browser_fill", { selector: "#otp", value: "123456" }]], '{"ok":true,"code":123456}');
      const text = stored(msgs);
      expect(text).not.toContain("123456");
      expectRoundTrip(msgs);
    }
  });

  it("hides SQL-quoted and hex spellings and header pairs with a short password", () => {
    const secret = ["it's-", "Secr3t99"].join("");
    const hex = Array.from(new TextEncoder().encode(secret), (x) => x.toString(16).padStart(2, "0")).join("");
    const msgs = run(`password is ${secret}`, [
      ["run_shell", { command: `psql -c "ALTER USER app PASSWORD '${secret.replace(/'/g, "''")}'"` }],
      ["run_shell", { command: `echo ${hex} | xxd -r -p` }],
      ["run_shell", { command: `echo 0x${hex.toUpperCase()}` }],
    ]);
    const text = stored(msgs);
    expect(text).not.toContain("s-Secr3t99");
    expect(text).not.toContain(hex);
    expect(text).not.toContain(hex.toUpperCase());
    expectRoundTrip(msgs);

    const short = "pw9!";
    const basic = `Basic ${b64(`bob:${short}`)}`;
    const pairs = run(`password: ${short}`, [
      ["http_request", JSON.stringify({ url: "https://a.example", headers: [["Authorization", basic]] })],
      ["http_request", { url: "https://a.example", headers: [["authorization", basic]] }],
      ["write_file", { path: "c.py", content: `requests.get(u, headers={'Authorization': '${basic}'})` }],
    ]);
    expect(stored(pairs)).not.toContain(b64(`bob:${short}`));
    expectRoundTrip(pairs);
  });

  it("still masks a cookie header value written out in text", () => {
    const secret = ["Fluffy", "2024x"].join("");
    const msgs = run(`password is ${secret}`, [
      ["run_shell", { command: "curl -H 'Cookie: sid=abc123; theme=dark' https://a.example" }],
    ]);
    const text = stored(msgs);
    expect(text).not.toContain("sid=abc123");
    expect(text).toContain("Cookie: <withheld");
    expectRoundTrip(msgs);
  });

  it("masks a large text with many cookie headers in linear time", () => {
    const secret = ["Fluffy", "2024x"].join("");
    const big = JSON.stringify({ ok: true, body: "cookie:".repeat(45_000), last: "cookie: a=b" });
    const msgs = run(`password is ${secret}`, [["web_fetch", { url: "https://a.example" }]], big);
    const t0 = performance.now();
    const turns = checkpointTurnsFrom(msgs);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(turns[3].content).not.toContain("a=b");
    expectRoundTrip(msgs);
  });

  it("keeps a JSON result's other bytes when a held code is a number in it", () => {
    const result = '{\n  "id": 12345678901234567890,\n  "code": 482913,\n  "limit": -482913,\n  "ratio": 482913.5\n}';
    const msgs = run("482913", [["read_file", { path: "a" }]], result);
    const turns = checkpointTurnsFrom(msgs);
    const stored3 = turns[3].content;
    expect(stored3).toContain('"id": 12345678901234567890');
    expect(stored3).toContain('"limit": -482913');
    expect(stored3).toContain('"ratio": 482913.5');
    expect(stored3).toMatch(/\n {2}"code": "<withheld-num:held-[0-9a-f]{24}:\d+>",\n/);
    const parsed = JSON.parse(stored3);
    expect(parsed.limit).toBe(-482913);
    expect(parsed.ratio).toBe(482913.5);
    expectRoundTrip(msgs);
  });
});
