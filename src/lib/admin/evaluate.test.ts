import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { transition } from "../intake/repo";

type Deps = { signal?: AbortSignal; fetchImpl?: typeof fetch };
const evaluateMock = vi.fn<(id: number, deps?: Deps) => Promise<string>>();
vi.mock("../intake/evaluate/evaluate-row", () => ({
  evaluateSubmissionRow: (id: number, deps?: Deps) => evaluateMock(id, deps),
}));

import {
  evaluateAllQueued,
  evaluateDue,
  evaluateNow,
  recoverApproving,
  showEvaluate,
  showRecover,
} from "./evaluate";

let t: TestDb;
const KEYS = [
  "TURSO_DATABASE_URL",
  "DATA_ENV",
  "INTAKE_RUNNER",
  "INTAKE_DAILY_EVALUATION_CAP",
  "ANTHROPIC_API_KEY",
] as const;
const saved: Record<string, string | undefined> = {};
const minutesAgo = (m: number) =>
  new Date(Date.now() - m * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  delete process.env.INTAKE_DAILY_EVALUATION_CAP;
  process.env.INTAKE_RUNNER = "server";
  process.env.ANTHROPIC_API_KEY = "sk-ant-secret-key";
  evaluateMock.mockReset();
  // Default: behave like the real evaluator (claim, then finish).
  evaluateMock.mockImplementation(async (id) => {
    if (
      !(await transition("submissions", id, "queued", "evaluating", {
        actor: "evaluate",
        action: "evaluate.start",
      }))
    )
      return "skipped";
    await transition("submissions", id, "evaluating", "evaluated", {
      actor: "evaluate",
      action: "evaluate.finish",
    });
    return "evaluated";
  });
  resetDb();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
});

async function sub(status: string, ageMin = 60): Promise<number> {
  const r = await t.client.execute({
    sql: "INSERT INTO submissions (url, status, status_changed_at, evaluated_at) VALUES ('https://a.example/', ?, ?, 'x') RETURNING id",
    args: [status, minutesAgo(ageMin)],
  });
  return Number(r.rows[0].id);
}
const row = async (id: number) =>
  (
    await t.client.execute({
      sql: "SELECT status, last_error FROM submissions WHERE id = ?",
      args: [id],
    })
  ).rows[0];
const actions = async () =>
  (await t.client.execute("SELECT action FROM audit_log ORDER BY id")).rows.map((r) =>
    String(r.action)
  );

describe("evaluateNow", () => {
  it("evaluates a queued row and answers its new status", async () => {
    const id = await sub("queued");
    const r = await evaluateNow("submissions", id, "octo");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, status: "evaluated" });
    expect(evaluateMock.mock.calls[0][0]).toBe(id);
    expect((await row(id)).status).toBe("evaluated");
  });

  it.each(["evaluated", "approving", "approved", "rejected", "duplicate", "failed"])(
    "a %s row answers conflict and calls nothing",
    async (status) => {
      const id = await sub(status);
      const r = await evaluateNow("submissions", id, "octo");
      expect(r.status).toBe(409);
      expect(evaluateMock).not.toHaveBeenCalled();
    }
  );

  it("an unknown row answers 404", async () => {
    expect((await evaluateNow("submissions", 999, "octo")).status).toBe(404);
  });

  it("an evaluating row 11 minutes old is requeued (audited) and evaluated", async () => {
    const id = await sub("evaluating", 11);
    const r = await evaluateNow("submissions", id, "octo");
    expect(r.status).toBe(200);
    expect(evaluateMock).toHaveBeenCalledTimes(1);
    expect(await actions()).toContain("submission.evaluate.requeue");
    expect((await row(id)).status).toBe("evaluated");
  });

  it("an evaluating row 9 minutes old answers conflict", async () => {
    const id = await sub("evaluating", 9);
    const r = await evaluateNow("submissions", id, "octo");
    expect(r.status).toBe(409);
    expect(evaluateMock).not.toHaveBeenCalled();
  });

  it("refuses the click when today's evaluations reached the cap", async () => {
    process.env.INTAKE_DAILY_EVALUATION_CAP = "2";
    for (let i = 0; i < 2; i++) {
      await t.client.execute({
        sql: "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at) VALUES ('evaluate', 'evaluate.start', 'submission', 1, '{}', ?)",
        args: [minutesAgo(0)],
      });
    }
    const id = await sub("queued");
    const r = await evaluateNow("submissions", id, "octo");
    expect(r.status).toBe(429);
    expect(String((r.body as { error: string }).error)).toMatch(/cap/i);
    expect(evaluateMock).not.toHaveBeenCalled();
    expect((await row(id)).status).toBe("queued");
  });

  it("graduation evaluations count toward the same cap", async () => {
    process.env.INTAKE_DAILY_EVALUATION_CAP = "1";
    await t.client.execute({
      sql: "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at) VALUES ('evaluate', 'graduation.evaluate_start', 'graduation', 1, '{}', ?)",
      args: [minutesAgo(0)],
    });
    const id = await sub("queued");
    expect((await evaluateNow("submissions", id, "octo")).status).toBe(429);
  });

  it("yesterday's evaluations do not count toward the cap", async () => {
    process.env.INTAKE_DAILY_EVALUATION_CAP = "1";
    await t.client.execute(
      "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at) VALUES ('evaluate', 'evaluate.start', 'submission', 1, '{}', '2000-01-01T23:59:59Z')"
    );
    const id = await sub("queued");
    expect((await evaluateNow("submissions", id, "octo")).status).toBe(200);
  });

  it("an evaluation past the deadline ends failed with last_error, and the answer has no key", async () => {
    evaluateMock.mockImplementation(async (id) => {
      await transition("submissions", id, "queued", "evaluating", {
        actor: "evaluate",
        action: "evaluate.start",
      });
      await new Promise((r) => setTimeout(r, 200));
      throw new Error(`boom ${process.env.ANTHROPIC_API_KEY}`);
    });
    const id = await sub("queued");
    const r = await evaluateNow("submissions", id, "octo", { deadlineMs: 20 });
    expect(r.status).toBe(504);
    expect(JSON.stringify(r.body)).not.toContain("sk-ant-secret-key");
    const after = await row(id);
    expect(after.status).toBe("failed");
    expect(String(after.last_error)).toMatch(/did not finish/);
    // The abandoned attempt keeps the row's in-process lock until it settles.
    expect((await evaluateNow("submissions", id, "octo")).status).toBe(409);
    await new Promise((r) => setTimeout(r, 250));
  });

  it("the deadline cancels the abandoned evaluation and its outbound requests", async () => {
    let seen: Deps | undefined;
    evaluateMock.mockImplementation(async (id, deps) => {
      seen = deps;
      await transition("submissions", id, "queued", "evaluating", {
        actor: "evaluate",
        action: "evaluate.start",
      });
      await new Promise((r) => setTimeout(r, 100));
      return "evaluated";
    });
    const id = await sub("queued");
    const r = await evaluateNow("submissions", id, "octo", { deadlineMs: 20 });
    expect(r.status).toBe(504);
    expect(seen?.signal?.aborted).toBe(true);
    const inner = vi.fn<typeof fetch>(async () => new Response("ok"));
    vi.stubGlobal("fetch", inner);
    try {
      await seen!.fetchImpl!("https://x.example/");
      expect((inner.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      await new Promise((r) => setTimeout(r, 150));
    }
  });

  it("two concurrent clicks on one row call the evaluator once", async () => {
    const id = await sub("queued");
    const [a, b] = await Promise.all([
      evaluateNow("submissions", id, "octo"),
      evaluateNow("submissions", id, "octo"),
    ]);
    expect(evaluateMock).toHaveBeenCalledTimes(1);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
  });

  it("answers failed with the stored error when the evaluator fails", async () => {
    evaluateMock.mockImplementation(async (id) => {
      await transition("submissions", id, "queued", "evaluating", {
        actor: "evaluate",
        action: "evaluate.start",
      });
      await transition("submissions", id, "evaluating", "failed", {
        actor: "evaluate",
        action: "evaluate.fail",
        fields: { last_error: "Error: page unreachable" },
      });
      return "failed";
    });
    const id = await sub("queued");
    const r = await evaluateNow("submissions", id, "octo");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "failed", lastError: "Error: page unreachable" });
  });

  it("is refused when the intake runs in Actions", async () => {
    process.env.INTAKE_RUNNER = "actions";
    const id = await sub("queued");
    expect((await evaluateNow("submissions", id, "octo")).status).toBe(409);
    expect(evaluateMock).not.toHaveBeenCalled();
  });
});

describe("Re-evaluate in server mode", () => {
  it("requeues an evaluated row and evaluates it inside the request (no dispatch)", async () => {
    const { loadSubmission, reevaluate } = await import("./submissions");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const id = await sub("failed");
    const r = await reevaluate((await loadSubmission(id))!, "octo");
    vi.unstubAllGlobals();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "evaluated" });
    expect(evaluateMock.mock.calls[0][0]).toBe(id);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await actions()).toContain("submission.reevaluate");
  });
});

describe("Re-evaluate at the daily cap", () => {
  it("is refused before the row leaves evaluated", async () => {
    const { loadSubmission, reevaluate } = await import("./submissions");
    process.env.INTAKE_DAILY_EVALUATION_CAP = "1";
    await t.client.execute({
      sql: "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at) VALUES ('evaluate', 'evaluate.start', 'submission', 99, '{}', ?)",
      args: [minutesAgo(0)],
    });
    const id = await sub("evaluated");
    const r = await reevaluate((await loadSubmission(id))!, "octo");
    expect(r.status).toBe(429);
    expect((await row(id)).status).toBe("evaluated");
    expect(evaluateMock).not.toHaveBeenCalled();
  });
});

describe("recoverApproving", () => {
  it("returns an approving row older than 5 minutes to evaluated, audited", async () => {
    const id = await sub("approving", 6);
    const r = await recoverApproving("submissions", id, "octo");
    expect(r.status).toBe(200);
    const after = await row(id);
    expect(after.status).toBe("evaluated");
    expect(String(after.last_error)).toMatch(/did not finish/);
    expect(await actions()).toContain("submission.approve.recover");
  });
  it("leaves a recent approving row alone", async () => {
    const id = await sub("approving", 2);
    expect((await recoverApproving("submissions", id, "octo")).status).toBe(409);
    expect((await row(id)).status).toBe("approving");
  });
  it("is refused in actions mode (the approve job owns the row)", async () => {
    process.env.INTAKE_RUNNER = "actions";
    const id = await sub("approving", 60);
    expect((await recoverApproving("submissions", id, "octo")).status).toBe(409);
  });
  it("showRecover matches the same rule", () => {
    const now = Date.now();
    const at = (m: number) => new Date(now - m * 60_000).toISOString();
    expect(showRecover({ status: "approving", statusChangedAt: at(6) }, "server", now)).toBe(true);
    expect(showRecover({ status: "approving", statusChangedAt: at(2) }, "server", now)).toBe(false);
    expect(showRecover({ status: "approving", statusChangedAt: at(6) }, "actions", now)).toBe(
      false
    );
  });
  it.each(["src/pages/awesome/submissions/[id].astro", "src/pages/awesome/graduations/[id].astro"])(
    "%s offers the recovery button",
    (file) => {
      const src = readFileSync(file, "utf8");
      expect(src).toMatch(/showRecover\(/);
      expect(src).toMatch(/data-action="recover"/);
    }
  );
});

describe("evaluateAllQueued", () => {
  it("evaluates at most `limit` queued rows, oldest first", async () => {
    const ids = [await sub("queued"), await sub("queued"), await sub("queued")];
    await sub("evaluated");
    const r = await evaluateAllQueued("submissions", "octo", { limit: 2 });
    expect(r.status).toBe(200);
    expect(evaluateMock.mock.calls.map((c) => c[0]).sort()).toEqual([ids[0], ids[1]]);
    expect((await row(ids[2])).status).toBe("queued");
    expect((r.body as { results: unknown[] }).results).toHaveLength(2);
  });

  it("defaults to 3 rows", async () => {
    for (let i = 0; i < 5; i++) await sub("queued");
    await evaluateAllQueued("submissions", "octo");
    expect(evaluateMock).toHaveBeenCalledTimes(3);
  });
});

describe("evaluateDue (the background scheduler's pick)", () => {
  it("takes queued rows and evaluating rows stuck past the stale limit, never a live attempt", async () => {
    const queued = await sub("queued");
    const stuck = await sub("evaluating", 30);
    const live = await sub("evaluating", 2);
    await sub("evaluated");
    const r = await evaluateDue("submissions", "scheduler");
    expect(r.status).toBe(200);
    expect(evaluateMock.mock.calls.map((c) => c[0]).sort()).toEqual([queued, stuck]);
    expect((await row(stuck)).status).toBe("evaluated");
    expect((await row(live)).status).toBe("evaluating");
  });

  it("takes at most `limit` rows, oldest first", async () => {
    const ids = [await sub("queued"), await sub("queued"), await sub("queued")];
    await evaluateDue("submissions", "scheduler", { limit: 2 });
    expect(evaluateMock.mock.calls.map((c) => c[0]).sort()).toEqual([ids[0], ids[1]]);
  });

  it("does nothing with INTAKE_RUNNER=actions", async () => {
    await sub("queued");
    process.env.INTAKE_RUNNER = "actions";
    expect((await evaluateDue("submissions", "scheduler")).status).toBe(409);
    expect(evaluateMock).not.toHaveBeenCalled();
  });
});

describe("Evaluate controls", () => {
  it("are shown only in server mode, for queued or stale evaluating rows", () => {
    const now = Date.now();
    const at = (m: number) => new Date(now - m * 60_000).toISOString();
    expect(showEvaluate({ status: "queued", statusChangedAt: at(1) }, "server", now)).toBe(true);
    expect(showEvaluate({ status: "queued", statusChangedAt: at(1) }, "actions", now)).toBe(false);
    expect(showEvaluate({ status: "evaluating", statusChangedAt: at(11) }, "server", now)).toBe(
      true
    );
    expect(showEvaluate({ status: "evaluating", statusChangedAt: at(9) }, "server", now)).toBe(
      false
    );
    expect(showEvaluate({ status: "evaluated", statusChangedAt: at(1) }, "server", now)).toBe(
      false
    );
  });

  it.each(["src/pages/awesome/submissions/[id].astro", "src/pages/awesome/graduations/[id].astro"])(
    "%s gates its Evaluate button on showEvaluate",
    (file) => {
      const src = readFileSync(file, "utf8");
      expect(src).toMatch(/showEvaluate\(/);
      expect(src).toMatch(/data-action="evaluate"/);
    }
  );

  it("the queue page gates 'Evaluate all queued' on server mode", () => {
    const src = readFileSync("src/pages/awesome/index.astro", "utf8");
    expect(src).toMatch(/intakeRunnerMode\(/);
    expect(src).toMatch(/Evaluate all queued/);
  });
});
