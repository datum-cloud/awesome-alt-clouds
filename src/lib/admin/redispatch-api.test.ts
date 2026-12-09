import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { signSession } from "./session";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("../intake/dispatch", () => ({
  dispatch: (...a: unknown[]) => dispatchMock(...a),
}));

import { POST } from "../../pages/api/awesome/redispatch";

const SITE = "https://www.alt-cloud.org";
let t: TestDb;
let cloudId = 0;
const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "SESSION_SECRET", "ADMIN_EMAIL_DOMAINS"] as const;
const saved: Record<string, string | undefined> = {};
const minutesAgo = (m: number) =>
  new Date(Date.now() - m * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");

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
    "INSERT INTO clouds (slug, name, url, description, score, unverified, category, date_added) VALUES ('turbo','Turbo','https://turbo.example/','d',2,1,'Workload Clouds','2026-01-01') RETURNING id"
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
function call(
  body: unknown,
  opts: { login?: string | null; origin?: string | null; raw?: string } = {}
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.login !== null) headers.cookie = cookie(opts.login ?? "octo@datum.net");
  if (opts.origin !== null) headers.origin = opts.origin ?? SITE;
  const request = new Request(`${SITE}/api/awesome/redispatch`, {
    method: "POST",
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
  return POST({ request } as unknown as Parameters<typeof POST>[0]);
}

let n = 0;
async function sub(status: string, ageMin = 60, batch = true): Promise<number> {
  let batchId: number | null = null;
  if (batch) {
    n += 1;
    const b = await t.client.execute({
      sql: "INSERT INTO submission_batches (token, source, created_at) VALUES (?, 'form', 'x') RETURNING id",
      args: [`b${n}`],
    });
    batchId = Number(b.rows[0].id);
  }
  const r = await t.client.execute({
    sql: "INSERT INTO submissions (url, batch_id, status, status_changed_at, evaluated_at) VALUES ('https://a.example/', ?, ?, ?, 'x') RETURNING id, batch_id",
    args: [batchId, status, minutesAgo(ageMin)],
  });
  return Number(r.rows[0].id);
}
async function grad(status: string, ageMin = 60): Promise<number> {
  n += 1;
  const r = await t.client.execute({
    sql: "INSERT INTO graduation_requests (cloud_id, token, source, status, created_at, status_changed_at) VALUES (?, ?, 'form', ?, 'x', ?) RETURNING id",
    args: [cloudId, `g${n}`, status, minutesAgo(ageMin)],
  });
  return Number(r.rows[0].id);
}
const audits = async () => (await t.client.execute("SELECT * FROM audit_log ORDER BY id")).rows;
const status = async (table: string, id: number) =>
  (await t.client.execute({ sql: `SELECT status FROM ${table} WHERE id = ?`, args: [id] })).rows[0]
    .status;

describe("allowed states and payloads", () => {
  it("queued submission with a batch -> evaluate-submission {batch_id}, audited, status untouched", async () => {
    const id = await sub("queued", 1);
    const batchId = Number(
      (await t.client.execute({ sql: "SELECT batch_id FROM submissions WHERE id = ?", args: [id] }))
        .rows[0].batch_id
    );
    const res = await call({ table: "submissions", id });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toMatchObject({ ok: true, dispatched: true });
    expect(dispatchMock).toHaveBeenCalledWith("evaluate-submission", { batch_id: batchId });
    expect(await status("submissions", id)).toBe("queued");
    const [a] = await audits();
    expect([a.actor, a.action, a.target_type, Number(a.target_id)]).toEqual([
      "octo@datum.net",
      "submission.redispatch",
      "submission",
      id,
    ]);
    expect(JSON.parse(String(a.payload))).toMatchObject({ event: "evaluate-submission" });
  });

  it("queued submission without a batch -> {submission_id}", async () => {
    const id = await sub("queued", 1, false);
    await call({ table: "submissions", id });
    expect(dispatchMock).toHaveBeenCalledWith("evaluate-submission", { submission_id: id });
  });

  it("approving submission -> approve-submission {id}", async () => {
    const id = await sub("approving", 1);
    expect((await call({ table: "submissions", id: String(id) })).status).toBe(200);
    expect(dispatchMock).toHaveBeenCalledWith("approve-submission", { id });
    expect(await status("submissions", id)).toBe("approving");
  });

  it("queued / approving graduation -> evaluate-graduation / approve-graduation {id}", async () => {
    const q = await grad("queued", 1);
    const a = await grad("approving", 1);
    await call({ table: "graduation_requests", id: q });
    await call({ table: "graduation_requests", id: a });
    expect(dispatchMock).toHaveBeenNthCalledWith(1, "evaluate-graduation", { id: q });
    expect(dispatchMock).toHaveBeenNthCalledWith(2, "approve-graduation", { id: a });
    const rows = await audits();
    expect(rows.map((r) => [r.action, r.target_type])).toEqual([
      ["graduation.redispatch", "graduation"],
      ["graduation.redispatch", "graduation"],
    ]);
  });

  it("a stale evaluating row is requeued (CAS + audit) and then dispatched, like the sweep", async () => {
    const id = await sub("evaluating", 45, false);
    const res = await call({ table: "submissions", id });
    expect(res.status).toBe(200);
    expect(await status("submissions", id)).toBe("queued");
    expect((await audits()).map((r) => r.action).sort()).toEqual([
      "submission.redispatch",
      "submission.redispatch.requeue",
    ]);
    expect(dispatchMock).toHaveBeenCalledWith("evaluate-submission", { submission_id: id });
  });

  it("reports a failed dispatch as dispatched=false (still 200 and audited)", async () => {
    dispatchMock.mockResolvedValue(false);
    const id = await sub("queued", 1);
    const res = await call({ table: "submissions", id });
    expect(res.status).toBe(200);
    expect((await res.json()).dispatched).toBe(false);
    expect(await audits()).toHaveLength(1);
  });

  it("never passes a target or db", async () => {
    const id = await sub("queued", 1);
    await call({ table: "submissions", id, target: "production", db: "x" });
    expect(JSON.stringify(dispatchMock.mock.calls)).not.toMatch(/target|"db"/);
  });
});

describe("disallowed", () => {
  it.each(["evaluated", "approved", "rejected", "failed", "duplicate", "watchlisted"])(
    "%s submission -> 409, no dispatch, no audit",
    async (s) => {
      const id = await sub(s);
      expect((await call({ table: "submissions", id })).status).toBe(409);
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(await audits()).toHaveLength(0);
    }
  );

  it("fresh evaluating (a job is probably running) -> 409", async () => {
    const id = await sub("evaluating", 5);
    expect((await call({ table: "submissions", id })).status).toBe(409);
    const g = await grad("evaluating", 5);
    expect((await call({ table: "graduation_requests", id: g })).status).toBe(409);
    expect(await status("submissions", id)).toBe("evaluating");
    expect(await audits()).toHaveLength(0);
  });

  it("400 for an unknown table or non-object body; 404 for malformed / unknown ids", async () => {
    expect((await call({ table: "clouds", id: 1 })).status).toBe(400);
    expect((await call({ id: 1 })).status).toBe(400);
    expect((await call(null, { raw: "[1]" })).status).toBe(400);
    expect((await call(null, { raw: "{nope" })).status).toBe(400);
    for (const id of ["abc", "0", -1, 1.5, "1e3", null, undefined]) {
      expect((await call({ table: "submissions", id })).status).toBe(404);
    }
    expect((await call({ table: "graduation_requests", id: 9999 })).status).toBe(404);
    expect((await call({ table: "submissions", id: 1, pad: "x".repeat(70_000) })).status).toBe(413);
  });
});

describe("auth", () => {
  it("401 / 403 without dispatching or auditing", async () => {
    const id = await sub("queued", 30);
    const body = { table: "submissions", id };
    expect((await call(body, { login: null })).status).toBe(401);
    expect((await call(body, { login: "mallory@evil.example" })).status).toBe(403);
    expect((await call(body, { origin: "https://evil.example" })).status).toBe(403);
    expect((await call(body, { origin: null })).status).toBe(403);
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await audits()).toHaveLength(0);
  });
});
