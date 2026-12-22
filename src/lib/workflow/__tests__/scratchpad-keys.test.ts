// The Flow scratchpad holds exactly the keys cards stored, whatever they are
// called.

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../tauri-api", () => ({ api: {} }));

import {
  __resetForTests,
  beginRun,
  getEntry,
  listKeys,
  setEntry,
  snapshot,
} from "../scratchpad";

afterEach(() => __resetForTests());

describe("scratchpad keys", () => {
  it("reads no value for a key nobody stored, object members included", () => {
    beginRun(1);
    for (const key of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(getEntry(key), key).toMatchObject({ ok: false, kind: "missing_key" });
    }
  });

  it("stores and lists a key named like an object member as a plain entry", () => {
    beginRun(1);
    expect(setEntry("__proto__", { stop: "yes" }).ok).toBe(true);
    expect(setEntry("constructor", "c").ok).toBe(true);
    expect(getEntry("stop").ok).toBe(false);
    expect(getEntry("__proto__")).toEqual({ ok: true, value: { stop: "yes" } });
    expect(getEntry("constructor")).toEqual({ ok: true, value: "c" });
    expect(listKeys().keys?.sort()).toEqual(["__proto__", "constructor"]);
    expect(Object.keys(snapshot()?.entries ?? {}).sort()).toEqual(["__proto__", "constructor"]);
  });

  it("keeps ordinary keys working", () => {
    beginRun(1);
    setEntry("plan", ["a"]);
    expect(getEntry("plan")).toEqual({ ok: true, value: ["a"] });
    expect(listKeys().keys).toEqual(["plan"]);
  });
});
