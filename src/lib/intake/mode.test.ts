import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import {
  ensureModePublished,
  intakeRunnerMode,
  publishRunnerMode,
  resetModePublished,
} from "./mode";

let t: TestDb;
const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "INTAKE_RUNNER"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  delete process.env.INTAKE_RUNNER;
  resetDb();
  resetModePublished();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
  resetModePublished();
});

async function stored(): Promise<string[]> {
  const { rows } = await t.client.execute("SELECT value FROM settings WHERE key = 'intake_runner'");
  return rows.map((r) => String(r.value));
}

describe("intakeRunnerMode", () => {
  it("defaults to actions when unset or empty", () => {
    expect(intakeRunnerMode({})).toBe("actions");
    expect(intakeRunnerMode({ INTAKE_RUNNER: "" })).toBe("actions");
  });
  it("reads server and actions, trimmed and case-insensitive", () => {
    expect(intakeRunnerMode({ INTAKE_RUNNER: "server" })).toBe("server");
    expect(intakeRunnerMode({ INTAKE_RUNNER: " Actions " })).toBe("actions");
  });
  it("refuses any other value (exactly one runner is live)", () => {
    expect(() => intakeRunnerMode({ INTAKE_RUNNER: "both" })).toThrow(/INTAKE_RUNNER/);
  });
});

describe("publishRunnerMode", () => {
  it("writes one settings row and overwrites it", async () => {
    await publishRunnerMode("server");
    expect(await stored()).toEqual(["server"]);
    await publishRunnerMode("actions");
    expect(await stored()).toEqual(["actions"]);
  });
});

describe("ensureModePublished", () => {
  it("publishes once per process", async () => {
    process.env.INTAKE_RUNNER = "server";
    await ensureModePublished();
    process.env.INTAKE_RUNNER = "actions";
    await ensureModePublished();
    expect(await stored()).toEqual(["server"]);
  });
  it("does not throw when the database is unreachable and retries on the next call", async () => {
    process.env.INTAKE_RUNNER = "server";
    process.env.TURSO_DATABASE_URL = "file:/nonexistent-dir/x.db";
    resetDb();
    await expect(ensureModePublished()).resolves.toBeUndefined();
    process.env.TURSO_DATABASE_URL = t.url;
    resetDb();
    await ensureModePublished();
    expect(await stored()).toEqual(["server"]);
  });
});
