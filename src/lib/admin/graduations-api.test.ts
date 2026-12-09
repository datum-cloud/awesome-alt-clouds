import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { signSession } from "./session";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("../intake/dispatch", () => ({
  dispatch: (...a: unknown[]) => dispatchMock(...a),
}));

import { POST } from "../../pages/api/awesome/graduations/[id]";

const SITE = "https://www.alt-cloud.org";
let t: TestDb;
let cloudId = 0;
const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "SESSION_SECRET", "ADMIN_EMAIL_DOMAINS"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  process.env.SESSION_SECRET = "s".repeat(40);
  process.env.ADMIN_EMAIL_DOMAINS = "datum.net";
  dispatchMock.mockReset();
  dispatchMock.mockResolvedValue(true);
  resetDb();
  const r = await t.client.execute(
    "INSERT INTO clouds (slug, name, url, description, score, unverified, category, date_added)" +
      " VALUES ('turbo','Turbo','https://turbo.example.com/','Does things.',2,1,'Workload Clouds','2026-01-01') RETURNING id"
  );
  cloudId = Number(r.rows[0].id);
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
});

const cookie = (login = "octo@datum.net") =>
  `admin_session=${signSession({ sub: `jc:${login}`, email: login, exp: Math.floor(Date.now() / 1000) + 600 })}`;

interface CallOpts {
  login?: string | null;
  origin?: string | null;
  raw?: string;
}
function call(id: string | number, body: unknown, opts: CallOpts = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.login !== null) headers.cookie = cookie(opts.login ?? "octo@datum.net");
  if (opts.origin !== null) headers.origin = opts.origin ?? SITE;
  const request = new Request(`${SITE}/api/awesome/graduations/${id}`, {
    method: "POST",
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
  return POST({ request, params: { id: String(id) } } as unknown as Parameters<typeof POST>[0]);
}

let n = 0;
async function seed(
  over: Partial<{ status: string; score: number | null; target: string | null }> = {}
): Promise<number> {
  n += 1;
  const r = await t.client.execute({
    sql:
      "INSERT INTO graduation_requests (cloud_id, token, source, status, score, criteria, target_category," +
      " created_at, status_changed_at) VALUES (?, ?, 'form', ?, ?, '{}', ?, ?, ?) RETURNING id",
    args: [
      cloudId,
      `tok-${n}`,
      over.status ?? "evaluated",
      over.score === undefined ? 3 : over.score,
      over.target === undefined ? "Workload Clouds" : over.target,
      "2026-11-25T00:00:00Z",
      "2026-11-25T00:00:00Z",
    ],
  });
  return Number(r.rows[0].id);
}
const row = async (id: number) =>
  (await t.client.execute({ sql: "SELECT * FROM graduation_requests WHERE id = ?", args: [id] }))
    .rows[0];
const audit = async (id: number) =>
  (
    await t.client.execute({
      sql: "SELECT actor, action, payload FROM audit_log WHERE target_type='graduation' AND target_id = ? ORDER BY id",
      args: [id],
    })
  ).rows;

describe("auth", () => {
  it("rejects unauthenticated, non-allowlisted and cross-origin callers without touching the row", async () => {
    const id = await seed();
    const body = { action: "reject", reason: "x" };
    expect((await call(id, body, { login: null })).status).toBe(401);
    expect((await call(id, body, { login: "mallory@evil.example" })).status).toBe(403);
    expect((await call(id, body, { origin: "https://evil.example" })).status).toBe(403);
    expect((await call(id, body, { origin: null })).status).toBe(403);
    expect((await row(id)).status).toBe("evaluated");
    expect(await audit(id)).toHaveLength(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });
});

describe("request validation", () => {
  it("404 for ids that are not positive integers or do not exist", async () => {
    for (const bad of ["abc", "0", "-1", "1.5", "1e3", "01x"]) {
      expect((await call(bad, { action: "reject", reason: "x" })).status).toBe(404);
    }
    expect((await call(999, { action: "reject", reason: "x" })).status).toBe(404);
  });
  it("400 for bad JSON / action; 413 for an oversized body; JSON responses", async () => {
    const id = await seed();
    expect((await call(id, null, { raw: "{nope" })).status).toBe(400);
    expect((await call(id, null, { raw: "[1]" })).status).toBe(400);
    expect((await call(id, { action: "watchlist" })).status).toBe(400); // not a graduation action
    expect((await call(id, {})).status).toBe(400);
    const big = await call(id, { action: "reject", reason: "x".repeat(70_000) });
    expect(big.status).toBe(413);
    expect(big.headers.get("content-type")).toContain("application/json");
    expect(big.headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("approve", () => {
  it("evaluated -> approving with the chosen category, audited with the admin login, dispatched", async () => {
    const id = await seed();
    const res = await call(id, { action: "approve", category: "Sovereign Clouds" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: "approving", dispatched: true });
    const r = await row(id);
    expect(r.status).toBe("approving");
    expect(r.target_category).toBe("Sovereign Clouds");
    const [entry] = await audit(id);
    expect([entry.actor, entry.action]).toEqual(["octo@datum.net", "graduation.approve"]);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith("approve-graduation", { id });
    // the job flips the cloud, not the server
    const cloud = (await t.client.execute("SELECT unverified, category FROM clouds")).rows[0];
    expect([Number(cloud.unverified), cloud.category]).toEqual([1, "Workload Clouds"]);
  });

  it("without a category it keeps the evaluator's target", async () => {
    const id = await seed({ target: "Service Clouds" });
    expect((await call(id, { action: "approve" })).status).toBe(200);
    expect((await row(id)).target_category).toBe("Service Clouds");
  });

  it.each(["Cheap Clouds", "", 5, null, ["Workload Clouds"], "workload clouds"])(
    "validates the category against the taxonomy: %j -> 400",
    async (category) => {
      const id = await seed();
      const res = await call(id, { action: "approve", category });
      // null/absent falls back to the stored target (valid); everything else is a 400
      if (category === null) {
        expect(res.status).toBe(200);
        return;
      }
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe("category");
      expect((await row(id)).status).toBe("evaluated");
      expect(await audit(id)).toHaveLength(0);
      expect(dispatchMock).not.toHaveBeenCalled();
    }
  );

  it("needs a score of at least 2", async () => {
    for (const score of [0, 1, null]) {
      const id = await seed({ score });
      const res = await call(id, { action: "approve", category: "Workload Clouds" });
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe("score");
      expect((await row(id)).status).toBe("evaluated");
    }
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("refuses a cloud that is no longer unverified", async () => {
    const id = await seed();
    await t.client.execute("UPDATE clouds SET unverified = 0");
    expect((await call(id, { action: "approve" })).status).toBe(409);
    expect((await row(id)).status).toBe("evaluated");
  });

  it.each(["queued", "evaluating", "approving", "approved", "rejected", "failed"])(
    "a %s request cannot be approved (409)",
    async (status) => {
      const id = await seed({ status });
      expect((await call(id, { action: "approve", category: "Workload Clouds" })).status).toBe(409);
      expect((await row(id)).status).toBe(status);
      expect(dispatchMock).not.toHaveBeenCalled();
    }
  );

  it("double click: exactly one transition and dispatch, the loser gets 409 and no audit row", async () => {
    const id = await seed();
    const body = { action: "approve", category: "Workload Clouds" };
    const [a, b] = await Promise.all([call(id, body), call(id, body)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await audit(id)).toHaveLength(1);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect((await call(id, body)).status).toBe(409);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it("a failed dispatch still succeeds (the sweep retries)", async () => {
    dispatchMock.mockResolvedValue(false);
    const id = await seed();
    const res = await call(id, { action: "approve", category: "Workload Clouds" });
    expect(res.status).toBe(200);
    expect((await res.json()).dispatched).toBe(false);
    expect((await row(id)).status).toBe("approving");
  });

  it("never lets callers pick the dispatch target", async () => {
    const id = await seed();
    await call(id, {
      action: "approve",
      category: "Workload Clouds",
      target: "production",
      db: "x",
    });
    expect(dispatchMock).toHaveBeenCalledWith("approve-graduation", { id });
  });
});

describe("reject", () => {
  it("requires a non-empty, short reason without control characters", async () => {
    const id = await seed();
    for (const body of [
      { action: "reject" },
      { action: "reject", reason: "   " },
      { action: "reject", reason: 5 },
      { action: "reject", reason: "x".repeat(1001) },
      { action: "reject", reason: "bad\u0000" },
    ]) {
      const res = await call(id, body);
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe("reason");
    }
    expect((await row(id)).status).toBe("evaluated");
    expect(await audit(id)).toHaveLength(0);
  });

  it("evaluated -> rejected with the reason, audited with the actor, no dispatch", async () => {
    const id = await seed();
    const res = await call(id, { action: "reject", reason: "  Still no public pricing  " });
    expect(res.status).toBe(200);
    const r = await row(id);
    expect([r.status, r.reject_reason]).toEqual(["rejected", "Still no public pricing"]);
    const [entry] = await audit(id);
    expect([entry.actor, entry.action]).toEqual(["octo@datum.net", "graduation.reject"]);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("is a 409 from any state but evaluated", async () => {
    for (const status of ["queued", "failed", "approving", "approved"]) {
      const id = await seed({ status });
      expect((await call(id, { action: "reject", reason: "x" })).status).toBe(409);
    }
  });
});

describe("reevaluate", () => {
  it.each(["evaluated", "failed"])(
    "%s -> queued and dispatches evaluate-graduation",
    async (status) => {
      const id = await seed({ status });
      await t.client.execute({
        sql: "UPDATE graduation_requests SET last_error = 'old' WHERE id = ?",
        args: [id],
      });
      const res = await call(id, { action: "reevaluate" });
      expect(res.status).toBe(200);
      const r = await row(id);
      expect([r.status, r.last_error]).toEqual(["queued", null]);
      const [entry] = await audit(id);
      expect([entry.actor, entry.action]).toEqual(["octo@datum.net", "graduation.reevaluate"]);
      expect(dispatchMock).toHaveBeenCalledWith("evaluate-graduation", { id });
    }
  );

  it.each(["queued", "evaluating", "approving", "approved", "rejected"])(
    "%s cannot be re-evaluated (409)",
    async (status) => {
      const id = await seed({ status });
      expect((await call(id, { action: "reevaluate" })).status).toBe(409);
      expect((await row(id)).status).toBe(status);
      expect(dispatchMock).not.toHaveBeenCalled();
    }
  );

  it("double click: one wins, the other gets 409 without a second audit row", async () => {
    const id = await seed();
    const [a, b] = await Promise.all([
      call(id, { action: "reevaluate" }),
      call(id, { action: "reevaluate" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await audit(id)).toHaveLength(1);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });
});
