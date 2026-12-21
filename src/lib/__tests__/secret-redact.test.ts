import { describe, expect, it } from "vitest";
import {
  endpointOrigin,
  hasCredentialShape,
  nameIsSecret,
  redactSecretText,
  redactSecretValue,
  redactUrl,
  sameOrigin,
} from "../secret-redact";
import { looksLikeSecret } from "../memory-client";

describe("secret-redact", () => {
  it("masks current key formats, flags, headers and bot tokens", () => {
    const line = [
      "spawn --token=ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      '{"api_key":"opaque-value-1","note":"sk-ant-' + 'api03-AAAAAAAAAAAAAAAAAAAA"}',
      "Authorization: Bearer opaqueBearerValue1",
      "sendMessage failed (https://api.telegram.org/bot123456789:" +
        "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ/sendMessage)",
      "x-api-key: sk-or-v1-" + "0123456789abcdef0123",
      "--access-token opaque0123456789value",
    ].join(" ");
    const out = redactSecretText(line);
    for (const leaked of [
      "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      "opaque-value-1",
      "sk-ant-api03",
      "opaqueBearerValue1",
      "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ",
      "sk-or-v1",
      "opaque0123456789value",
    ]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain("api.telegram.org");
  });

  it("leaves ordinary diagnostics readable", () => {
    const line =
      "ingested 12 files from /Users/me/notes in 340ms (max_tokens=4096, model=qwen2.5)";
    expect(redactSecretText(line)).toBe(line);
  });

  it("masks URL userinfo and query values", () => {
    expect(redactUrl("https://u:p@host.example:8443/a?api_key=s&x=1#f")).toBe(
      "https://<redacted>@host.example:8443/a?api_key=<redacted>&x=<redacted>#<redacted>",
    );
  });

  it("masks values by key name in structured detail", () => {
    const out = JSON.stringify(
      redactSecretValue({
        headers: { "x-api-key": "opaque", Accept: "application/json" },
        env: { DATABASE_URL: "anything" },
        message: "plain",
      }),
    );
    expect(out).not.toContain("opaque");
    expect(out).not.toContain("anything");
    expect(out).toContain("application/json");
    expect(out).toContain("plain");
  });

  it("memory secret filter recognises formats the old list missed", () => {
    for (const v of [
      "sk-ant-" + "api03-abcdefghijklmnopqrstuvwxyz",
      "sk-proj-" + "abcdefghijklmnopqrstuvwxyz0123",
      "sk-or-v1-0123456789abcdef0123456789",
      "github_pat_" + "11ABCDEFG0123456789_abcdefghij",
      "glpat-" + "abcdefghijklmnopqrst",
      "AIza" + "SyA1234567890abcdefghijklmnopqrstuv",
      "xapp-" + "1-A0123456789-0123456789-abcdef",
      "ghu_" + "abcdefghijklmnopqrstuvwxyz0123456789",
    ]) {
      expect(looksLikeSecret(v)).toBe(true);
      expect(hasCredentialShape(v)).toBe(true);
    }
    expect(looksLikeSecret("I prefer dark mode and short answers")).toBe(false);
  });

  it("compares origins for key binding", () => {
    expect(sameOrigin("https://api.x.example/v1", "https://api.x.example/v2")).toBe(true);
    expect(sameOrigin("https://api.x.example", "https://api.x.example:443/")).toBe(true);
    expect(sameOrigin("https://api.x.example", "https://evil.example")).toBe(false);
    expect(sameOrigin("https://api.x.example", "http://api.x.example")).toBe(false);
    expect(sameOrigin("not a url", "not a url")).toBe(false);
    expect(sameOrigin("api.x.example", "https://api.x.example/v1")).toBe(true);
    expect(endpointOrigin("matrix.example.org")).toBe("https://matrix.example.org");
    expect(endpointOrigin("  ")).toBeNull();
  });

  it("compares names word by word", () => {
    for (const n of [
      "api_key",
      "apiKey",
      "X-Api-Key",
      "--access-token",
      "OPENAI_API_KEY",
      "Authorization",
      "JSESSIONID",
      "set-cookie",
      "credentials",
      "GITHUB_PAT",
    ]) {
      expect(nameIsSecret(n), n).toBe(true);
    }
    for (const n of [
      "tokenizer",
      "author",
      "keyword",
      "sessions",
      "max_tokens",
      "monkey",
    ]) {
      expect(nameIsSecret(n), n).toBe(false);
    }
    const line = "tokenizer: qwen2 author: Jane Roe sessions: 3 keyword=apple";
    expect(redactSecretText(line)).toBe(line);
  });

  it("masks a whole Authorization header value whatever the scheme", () => {
    for (const line of [
      "Authorization: Token opaque0value1",
      "authorization: Bot abc.def.ghi",
    ]) {
      expect(redactSecretText(line)).toMatch(/: <redacted>$/);
    }
    const out = redactSecretText(
      "Authorization: Bearer opaqueBearerValue1 then sendMessage failed",
    );
    expect(out).toContain("then sendMessage failed");
    expect(out).not.toContain("opaqueBearerValue1");
  });

  it("does not flag prose that follows an auth-scheme word", () => {
    for (const prose of [
      "User prefers basic explanations without jargon",
      "Wants a weekly digest newsletter summary",
    ]) {
      expect(hasCredentialShape(prose)).toBe(false);
      expect(looksLikeSecret(prose)).toBe(false);
      expect(redactSecretText(prose)).toBe(prose);
    }
    expect(hasCredentialShape("Bearer abcdefghijklmnop0123")).toBe(true);
    expect(hasCredentialShape("Basic dXNlcjpwYXNz")).toBe(true);
  });

  it("masks names with digits or run-together words", () => {
    for (const n of [
      "password1",
      "pwd2",
      "newPassword2",
      "x-api-key2",
      "passwordconfirm",
      "tokenvalue",
      "apikeyvalue",
      "privatekeypem",
    ]) {
      expect(nameIsSecret(n), n).toBe(true);
    }
    for (const n of ["keywords", "authors", "keyboard2", "tokenizers"]) {
      expect(nameIsSecret(n), n).toBe(false);
    }
    const out = JSON.stringify(
      redactSecretValue({ password1: "hunter2", passwordconfirm: "hunter2" }),
    );
    expect(out).not.toContain("hunter2");
  });

  it("does not flag CamelCase words after an auth-scheme word", () => {
    for (const prose of [
      "User prefers basic JavaScript explanations",
      "digest McDonalds menu",
      "basic PowerShell scripting",
    ]) {
      expect(hasCredentialShape(prose)).toBe(false);
      expect(looksLikeSecret(prose)).toBe(false);
      expect(redactSecretText(prose)).toBe(prose);
    }
    expect(hasCredentialShape("Basic QWxhZGRpbjpvcGVuU2VzYW1l")).toBe(true);
    expect(
      redactSecretText("authorization: required for all users"),
    ).toContain("for all users");
    expect(redactSecretText("Authorization: Custom opaquevalue")).toBe(
      "Authorization: <redacted>",
    );
  });
});
