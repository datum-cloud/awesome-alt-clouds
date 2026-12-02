import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch } from "./dispatch";

const KEYS = [
  "DATA_ENV",
  "TURSO_DATABASE_URL",
  "TURSO_ORG",
  "GITHUB_DISPATCH_TOKEN",
  "INTAKE_RUNNER",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.GITHUB_DISPATCH_TOKEN = "tok";
  process.env.DATA_ENV = "production";
  process.env.TURSO_ORG = "datum";
  process.env.TURSO_DATABASE_URL = "libsql://alt-cloud-datum.turso.io";
  process.env.INTAKE_RUNNER = "server";
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("dispatch in server mode", () => {
  it.each([
    ["evaluate-submission", { batch_id: 1 }],
    ["approve-submission", { id: 1 }],
    ["evaluate-graduation", { id: 1 }],
    ["approve-graduation", { id: 1 }],
  ] as const)("%s makes no GitHub call and logs no error", async (event, payload) => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await dispatch(event, payload)).toBe(false);
    expect(f).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
  });

  it("still sends data-changed (README sync is not part of the intake runner)", async () => {
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", f);
    expect(await dispatch("data-changed", {})).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("in actions mode evaluate-submission is dispatched as before", async () => {
    process.env.INTAKE_RUNNER = "actions";
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", f);
    expect(await dispatch("evaluate-submission", { batch_id: 1 })).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
