import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Result } from "../admin/submissions";

const evaluateDueMock = vi.fn<(table: string, actor: string) => Promise<Result>>();
vi.mock("../admin/evaluate", () => ({
  evaluateDue: (table: string, actor: string) => evaluateDueMock(table, actor),
}));
const publishMock = vi.fn(async () => undefined);
vi.mock("./mode", async (orig) => ({
  ...(await orig<typeof import("./mode")>()),
  ensureModePublished: () => publishMock(),
}));

import { runIntakeTick, schedulerIntervalMs, startIntakeScheduler } from "./scheduler";

const ok = (results: unknown[]): Result => ({ status: 200, body: { ok: true, results } });

beforeEach(() => {
  evaluateDueMock.mockReset();
  evaluateDueMock.mockResolvedValue(ok([]));
  publishMock.mockClear();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("schedulerIntervalMs", () => {
  it("runs only with INTAKE_RUNNER=server, every 120 s by default", () => {
    expect(schedulerIntervalMs({ INTAKE_RUNNER: "server" })).toBe(120_000);
    expect(schedulerIntervalMs({})).toBeNull();
    expect(schedulerIntervalMs({ INTAKE_RUNNER: "actions" })).toBeNull();
    expect(schedulerIntervalMs({ INTAKE_RUNNER: "bogus" })).toBeNull();
  });

  it("INTAKE_SCHEDULER_SECONDS sets the period; 0 turns it off; garbage keeps the default", () => {
    expect(schedulerIntervalMs({ INTAKE_RUNNER: "server", INTAKE_SCHEDULER_SECONDS: "30" })).toBe(
      30_000
    );
    expect(
      schedulerIntervalMs({ INTAKE_RUNNER: "server", INTAKE_SCHEDULER_SECONDS: "0" })
    ).toBeNull();
    expect(schedulerIntervalMs({ INTAKE_RUNNER: "server", INTAKE_SCHEDULER_SECONDS: "x" })).toBe(
      120_000
    );
  });
});

describe("runIntakeTick", () => {
  it("evaluates due submissions and graduations as the 'scheduler' actor, and publishes the mode", async () => {
    evaluateDueMock.mockImplementation(async (table) =>
      ok(table === "submissions" ? [{ id: 1, status: "evaluated" }] : [])
    );
    const summary = await runIntakeTick();
    expect(evaluateDueMock.mock.calls.sort()).toEqual([
      ["graduation_requests", "scheduler"],
      ["submissions", "scheduler"],
    ]);
    expect(publishMock).toHaveBeenCalled();
    expect(summary).toEqual({ submissions: 1, graduation_requests: 0 });
  });

  it("one table failing does not stop the other", async () => {
    evaluateDueMock.mockImplementation(async (table) => {
      if (table === "submissions") throw new Error("db down");
      return ok([{ id: 7 }]);
    });
    expect(await runIntakeTick()).toEqual({ submissions: "error", graduation_requests: 1 });
  });
});

describe("startIntakeScheduler", () => {
  const silent = { log: () => undefined, error: () => undefined };

  it("returns null (no timer) unless the server runs intake", () => {
    expect(startIntakeScheduler({ env: {}, ...silent })).toBeNull();
  });

  it("ticks after a short start delay, then every period, and logs each tick (the heartbeat)", async () => {
    const log = vi.fn();
    const stop = startIntakeScheduler({
      env: { INTAKE_RUNNER: "server", INTAKE_SCHEDULER_SECONDS: "60" },
      log,
      error: () => undefined,
    });
    expect(stop).not.toBeNull();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(evaluateDueMock).toHaveBeenCalledTimes(2); // one tick = both tables
    await vi.advanceTimersByTimeAsync(60_000);
    expect(evaluateDueMock).toHaveBeenCalledTimes(4);
    expect(log.mock.calls.filter((c) => String(c[0]).startsWith("[scheduler] tick"))).toHaveLength(
      2
    );
    stop!.stop();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(evaluateDueMock).toHaveBeenCalledTimes(4);
  });

  it("never runs two ticks at once (a slow tick makes the next one skip)", async () => {
    const pending: Array<() => void> = [];
    const finish = () => pending.splice(0).forEach((f) => f());
    evaluateDueMock.mockImplementation(
      () => new Promise<Result>((resolve) => pending.push(() => resolve(ok([]))))
    );
    const stop = startIntakeScheduler({
      env: { INTAKE_RUNNER: "server", INTAKE_SCHEDULER_SECONDS: "10" },
      ...silent,
    });
    await vi.advanceTimersByTimeAsync(15_000 + 30_000);
    expect(evaluateDueMock).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(evaluateDueMock.mock.calls.length).toBeGreaterThan(2);
    stop!.stop();
  });

  it("a throwing tick is logged and the scheduler keeps going", async () => {
    publishMock.mockRejectedValueOnce(new Error("boom") as never);
    const error = vi.fn();
    const stop = startIntakeScheduler({
      env: { INTAKE_RUNNER: "server", INTAKE_SCHEDULER_SECONDS: "10" },
      log: () => undefined,
      error,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(error).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(evaluateDueMock).toHaveBeenCalled();
    stop!.stop();
  });
});

describe("request-driven ticks (timers stall while Datum parks the instance)", () => {
  const silent = { log: () => undefined, error: () => undefined };

  it("a request ticks when the last tick is older than the period by the wall clock", async () => {
    let wall = Date.parse("2026-12-03T00:00:00Z");
    const s = startIntakeScheduler({
      env: { INTAKE_RUNNER: "server", INTAKE_SCHEDULER_SECONDS: "120" },
      now: () => wall,
      ...silent,
    })!;
    s.onRequest(); // never ticked yet: due
    await vi.advanceTimersByTimeAsync(0);
    expect(evaluateDueMock).toHaveBeenCalledTimes(2);

    wall += 60_000;
    s.onRequest(); // too soon
    await vi.advanceTimersByTimeAsync(0);
    expect(evaluateDueMock).toHaveBeenCalledTimes(2);

    wall += 61_000; // the instance was parked: timers did not fire, the wall clock moved on
    s.onRequest();
    await vi.advanceTimersByTimeAsync(0);
    expect(evaluateDueMock).toHaveBeenCalledTimes(4);
    s.stop();
  });

  it("onRequest never starts a second tick while one runs", async () => {
    let wall = 0;
    const pending: Array<() => void> = [];
    evaluateDueMock.mockImplementation(
      () => new Promise<Result>((resolve) => pending.push(() => resolve(ok([]))))
    );
    const s = startIntakeScheduler({
      env: { INTAKE_RUNNER: "server" },
      now: () => wall,
      ...silent,
    })!;
    s.onRequest();
    wall += 10 * 60_000;
    s.onRequest();
    await vi.advanceTimersByTimeAsync(0);
    expect(evaluateDueMock).toHaveBeenCalledTimes(2);
    pending.splice(0).forEach((f) => f());
    s.stop();
  });
});

describe("wiring", () => {
  it("compute/bundle.js bundles the scheduler and compute/server.js starts it after listening", () => {
    const bundle = readFileSync("compute/bundle.js", "utf8");
    expect(bundle).toContain('"intake-scheduler.mjs"');
    expect(bundle).toContain("scheduler.ts");
    const server = readFileSync("compute/server.js", "utf8");
    expect(server).toContain("intake-scheduler.mjs");
    expect(server).toMatch(/startIntakeScheduler\(/);
    expect(server).toMatch(/scheduler\?\.onRequest\(\)/);
  });

  it("the image ships the scheduler bundle (Dockerfile.datum copies it, .dockerignore lets it in)", () => {
    expect(readFileSync("Dockerfile.datum", "utf8")).toContain(
      "COPY dist/server/intake-scheduler.mjs ./dist/server/intake-scheduler.mjs"
    );
    expect(readFileSync(".dockerignore", "utf8")).toContain("!dist/server/intake-scheduler.mjs");
  });
});
