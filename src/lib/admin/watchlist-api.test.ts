import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { signSession } from "./session";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("../intake/dispatch", () => ({
  dispatch: (...a: unknown[]) => dispatchMock(...a),
}));

import { POST } from "../../pages/api/awesome/watchlist/[id]";

const SITE = "https://www.alt-cloud.org";
let t: TestDb;
let wid = 0;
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
    "INSERT INTO watchlist (name, url, category, date_added, reason_not_qualifying, criteria_need, last_reviewed) VALUES ('Acme','https://acme.example/','X','2026-01-01','r','c','2026-01-02') RETURNING id"
  );
  wid = Number(r.rows[0].id);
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
  const request = new Request(`${SITE}/api/awesome/watchlist/${id}`, {
    method: "POST",
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
  return POST({ request, params: { id: String(id) } } as unknown as Parameters<typeof POST>[0]);
}

async function evidence(status = "new", watchlistId = wid): Promise<number> {
  const r = await t.client.execute({
    sql: "INSERT INTO watchlist_evidence (watchlist_id, evidence_url, note, status, created_at) VALUES (?, NULL, 'n', ?, '2026-11-25T00:00:00Z') RETURNING id",
    args: [watchlistId, status],
  });
  return Number(r.rows[0].id);
}
const ev = async (id: number) =>
  (await t.client.execute({ sql: "SELECT * FROM watchlist_evidence WHERE id = ?", args: [id] }))
    .rows[0];
const audit = async (type: string, id: number) =>
  (
    await t.client.execute({
      sql: "SELECT actor, action, payload FROM audit_log WHERE target_type = ? AND target_id = ? ORDER BY id",
      args: [type, id],
    })
  ).rows;
const auditCount = async () =>
  Number((await t.client.execute("SELECT count(*) AS n FROM audit_log")).rows[0].n);

describe("auth and validation", () => {
  it("401 / 403 without touching anything", async () => {
    const e = await evidence();
    const body = { action: "accept", evidenceId: e };
    expect((await call(wid, body, { login: null })).status).toBe(401);
    expect((await call(wid, body, { login: "mallory@evil.example" })).status).toBe(403);
    expect((await call(wid, body, { origin: "https://evil.example" })).status).toBe(403);
    expect((await ev(e)).status).toBe("new");
    expect(await auditCount()).toBe(0);
  });

  it("404 for malformed or unknown watchlist ids; 400 for bad body/action; 413", async () => {
    for (const bad of ["abc", "0", "-1", "1.5"]) {
      expect((await call(bad, { action: "promote" })).status).toBe(404);
    }
    expect((await call(9999, { action: "promote" })).status).toBe(404);
    expect((await call(wid, null, { raw: "{nope" })).status).toBe(400);
    expect((await call(wid, { action: "explode" })).status).toBe(400);
    expect((await call(wid, { action: "accept" })).status).toBe(400);
    expect((await call(wid, { action: "accept", evidenceId: "x" })).status).toBe(400);
    expect((await call(wid, { action: "accept", evidenceId: 12345 })).status).toBe(404);
    expect((await call(wid, { action: "dismiss", note: "x".repeat(70_000) })).status).toBe(413);
  });

  it("evidence of another watchlist row is a 404", async () => {
    const other = Number(
      (
        await t.client.execute(
          "INSERT INTO watchlist (name, url, category, date_added, reason_not_qualifying, criteria_need, last_reviewed) VALUES ('B','https://b.example/','X','d','r','c','d') RETURNING id"
        )
      ).rows[0].id
    );
    const e = await evidence("new", other);
    expect((await call(wid, { action: "accept", evidenceId: e })).status).toBe(404);
    expect((await ev(e)).status).toBe("new");
  });
});

describe.each([
  ["accept", "accepted"],
  ["dismiss", "dismissed"],
] as const)("%s", (action, status) => {
  it("moves new evidence, audited with the admin login in the same write, no dispatch", async () => {
    const e = await evidence();
    const res = await call(wid, { action, evidenceId: e });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect((await ev(e)).status).toBe(status);
    const rows = await audit("watchlist_evidence", e);
    expect(rows).toHaveLength(1);
    expect([rows[0].actor, rows[0].action]).toEqual([
      "octo@datum.net",
      `watchlist.evidence.${action}`,
    ]);
    expect(JSON.parse(String(rows[0].payload))).toMatchObject({ from: "new", to: status });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("is a 409 with no audit row when already reviewed", async () => {
    const e = await evidence(status === "accepted" ? "dismissed" : "accepted");
    expect((await call(wid, { action, evidenceId: e })).status).toBe(409);
    expect(await auditCount()).toBe(0);
  });

  it("double click: exactly one winner and one audit row", async () => {
    const e = await evidence();
    const [a, b] = await Promise.all([
      call(wid, { action, evidenceId: e }),
      call(wid, { action, evidenceId: e }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await audit("watchlist_evidence", e)).toHaveLength(1);
  });
});

describe("promote", () => {
  it("queues a prefilled submission for the watchlist URL, audited, dispatches evaluate", async () => {
    const res = await call(wid, { action: "promote" });
    expect(res.status).toBe(200);
    const body = await res.json();
    const sub = (await t.client.execute("SELECT * FROM submissions")).rows[0];
    expect(sub).toMatchObject({ url: "https://acme.example/", status: "queued" });
    expect(Number(body.submissionId)).toBe(Number(sub.id));
    const batch = (await t.client.execute("SELECT * FROM submission_batches")).rows[0];
    expect(batch.id).toBe(sub.batch_id);
    expect(batch.source).toBe("form");
    expect(batch.ip_hash).toBeNull();
    const rows = await audit("watchlist", wid);
    expect(rows).toHaveLength(1);
    expect([rows[0].actor, rows[0].action]).toEqual(["octo@datum.net", "watchlist.promote"]);
    expect(dispatchMock).toHaveBeenCalledWith("evaluate-submission", {
      batch_id: Number(batch.id),
    });
    // the watchlist row stays until the approval removes it
    expect(Number((await t.client.execute("SELECT count(*) AS n FROM watchlist")).rows[0].n)).toBe(
      1
    );
  });

  it.each(["queued", "evaluating", "evaluated", "approving"])(
    "409 while an open %s submission exists for the URL (no new rows, no audit)",
    async (status) => {
      await t.client.execute({
        sql: "INSERT INTO submissions (url, status, evaluated_at) VALUES ('https://acme.example/', ?, 'x')",
        args: [status],
      });
      expect((await call(wid, { action: "promote" })).status).toBe(409);
      expect(
        Number((await t.client.execute("SELECT count(*) AS n FROM submissions")).rows[0].n)
      ).toBe(1);
      expect(
        Number((await t.client.execute("SELECT count(*) AS n FROM submission_batches")).rows[0].n)
      ).toBe(0);
      expect(await auditCount()).toBe(0);
      expect(dispatchMock).not.toHaveBeenCalled();
    }
  );

  it("double click: one submission, one audit row, one dispatch", async () => {
    const [a, b] = await Promise.all([
      call(wid, { action: "promote" }),
      call(wid, { action: "promote" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(
      Number((await t.client.execute("SELECT count(*) AS n FROM submissions")).rows[0].n)
    ).toBe(1);
    expect(await audit("watchlist", wid)).toHaveLength(1);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it("400 when the stored URL is not a public http(s) URL", async () => {
    await t.client.execute("UPDATE watchlist SET url = 'http://127.0.0.1/'");
    expect((await call(wid, { action: "promote" })).status).toBe(400);
    expect(await auditCount()).toBe(0);
  });

  it("a failed dispatch still succeeds (the sweep / Re-dispatch retries)", async () => {
    dispatchMock.mockResolvedValue(false);
    const res = await call(wid, { action: "promote" });
    expect(res.status).toBe(200);
    expect((await res.json()).dispatched).toBe(false);
  });
});
