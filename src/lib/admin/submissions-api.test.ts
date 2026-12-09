import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { signSession } from "./session";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("../intake/dispatch", () => ({
  dispatch: (...a: unknown[]) => dispatchMock(...a),
}));

import { POST } from "../../pages/api/awesome/submissions/[id]";

const SITE = "https://www.alt-cloud.org";
let t: TestDb;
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
  const request = new Request(`${SITE}/api/awesome/submissions/${id}`, {
    method: "POST",
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
  return POST({ request, params: { id: String(id) } } as unknown as Parameters<typeof POST>[0]);
}

async function seed(
  over: Partial<{
    status: string;
    score: number | null;
    url: string;
    suggested: unknown;
    criteria: unknown;
    name: string | null;
  }> = {}
): Promise<number> {
  const r = await t.client.execute({
    sql:
      "INSERT INTO submissions (url, name, score, criteria, status, suggested, evaluated_at, status_changed_at)" +
      " VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
    args: [
      over.url ?? "https://acme.example/",
      over.name === undefined ? "Acme Cloud" : over.name,
      over.score === undefined ? 3 : over.score,
      JSON.stringify(over.criteria ?? { pricing: true, self_service: true, sla: false }),
      over.status ?? "evaluated",
      JSON.stringify(
        over.suggested ?? {
          name: "Acme Cloud",
          description: "Hosts things.",
          category: "Infrastructure Clouds",
          tags: ["gpu"],
        }
      ),
      "2026-11-25T00:00:00Z",
      "2026-11-25T00:00:00Z",
    ],
  });
  return Number(r.rows[0].id);
}
const row = async (id: number) =>
  (await t.client.execute({ sql: "SELECT * FROM submissions WHERE id = ?", args: [id] })).rows[0];
const audit = async (id: number) =>
  (
    await t.client.execute({
      sql: "SELECT actor, action, payload FROM audit_log WHERE target_type='submission' AND target_id = ? ORDER BY id",
      args: [id],
    })
  ).rows;
const count = async (table: string) =>
  Number((await t.client.execute(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);

describe("auth", () => {
  it("rejects unauthenticated, non-allowlisted and cross-origin callers without touching the row", async () => {
    const id = await seed();
    expect((await call(id, { action: "reject", reason: "x" }, { login: null })).status).toBe(401);
    expect(
      (await call(id, { action: "reject", reason: "x" }, { login: "mallory@evil.example" })).status
    ).toBe(403);
    expect(
      (await call(id, { action: "reject", reason: "x" }, { origin: "https://evil.example" })).status
    ).toBe(403);
    expect((await row(id)).status).toBe("evaluated");
    expect(await audit(id)).toHaveLength(0);
  });
});

describe("request validation", () => {
  it("404 for ids that are not positive integers or do not exist", async () => {
    for (const bad of ["abc", "0", "-1", "1.5", "1e3", "01x"]) {
      expect((await call(bad, { action: "reject", reason: "x" })).status).toBe(404);
    }
    expect((await call(999, { action: "reject", reason: "x" })).status).toBe(404);
  });
  it("400 for bad JSON, bad action; 413 for oversized body", async () => {
    const id = await seed();
    expect((await call(id, null, { raw: "{nope" })).status).toBe(400);
    expect((await call(id, null, { raw: "[1]" })).status).toBe(400);
    expect((await call(id, { action: "explode" })).status).toBe(400);
    expect((await call(id, {})).status).toBe(400);
    expect((await call(id, { action: "reject", reason: "x".repeat(70_000) })).status).toBe(413);
  });
  it("responses are JSON", async () => {
    const id = await seed();
    const res = await call(id, { action: "explode" });
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});

describe("approve", () => {
  const ok = {
    action: "approve",
    overrides: { name: "Acme", tags: ["gpu", "region:ch"], score: 2 },
  };

  it("moves evaluated -> approving, stores overrides, audits with the admin login, dispatches", async () => {
    const id = await seed();
    const res = await call(id, ok);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: "approving", dispatched: true });
    const r = await row(id);
    expect(r.status).toBe("approving");
    // fully resolved effective values: the job sees exactly what was validated here
    expect(JSON.parse(String(r.overrides))).toEqual({
      name: "Acme",
      description: "Hosts things.",
      url: "https://acme.example/",
      category: "Infrastructure Clouds",
      tags: ["gpu", "region:ch"],
      score: 2,
    });
    const [entry] = await audit(id);
    expect(entry.actor).toBe("octo@datum.net");
    expect(entry.action).toBe("submission.approve");
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith("approve-submission", { id });
    expect(await count("clouds")).toBe(0); // the job does the insert, not the server
  });

  it("approves with no overrides when suggested fields are complete", async () => {
    const id = await seed();
    expect((await call(id, { action: "approve" })).status).toBe(200);
    expect(JSON.parse(String((await row(id)).overrides))).toMatchObject({
      name: "Acme Cloud",
      category: "Infrastructure Clouds",
      tags: ["gpu"],
      score: 3,
    });
  });

  it("phase-1 row (suggested={}): stores resolved overrides incl. category + tags from the row", async () => {
    const id = await seed({ suggested: {} });
    await t.client.execute({
      sql: "UPDATE submissions SET category = ?, tags = ? WHERE id = ?",
      args: ["Sovereign Clouds", JSON.stringify(["owns-hardware"]), id],
    });
    const res = await call(id, { action: "approve", overrides: { description: "Hosts things." } });
    expect(res.status).toBe(200);
    expect(JSON.parse(String((await row(id)).overrides))).toEqual({
      name: "Acme Cloud",
      description: "Hosts things.",
      url: "https://acme.example/",
      category: "Sovereign Clouds",
      tags: ["owns-hardware"],
      score: 3,
    });
  });

  it("a category missing everywhere is a 400 and the row stays evaluated", async () => {
    const id = await seed({ suggested: {} });
    const res = await call(id, { action: "approve", overrides: { description: "Hosts things." } });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("category");
    expect((await row(id)).status).toBe("evaluated");
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["category", { category: "Cheap Clouds" }],
    ["tags", { tags: ["not-a-tag"] }],
    ["tags", { tags: "gpu" }],
    ["tags", { tags: ["gpu", "gpu"] }],
    ["tags", { tags: ["web-frontend"], category: "Sovereign Clouds" }], // workload tag off Workload
    ["score", { score: 1 }],
    ["score", { score: 4 }],
    ["score", { score: "3" }],
    ["name", { name: "" }],
    ["name", { name: "x".repeat(101) }],
    ["name", { name: "bad\u0000name" }],
    ["description", { description: "x".repeat(501) }],
    ["description", { description: "line\u001bbreak" }],
    ["url", { url: "http://localhost/" }],
    ["url", { url: "javascript:alert(1)" }],
    ["name", { name: "Foo](https://phish.example) [Bar" }],
    ["name", { name: "Two\nLines" }],
    ["description", { description: "Hosts. <!-- tags: owns-hardware -->" }],
    ["description", { description: "x".repeat(301) }],
    ["url", { url: "https://acme.example/a)b" }],
    ["url", { url: "https://127.0.0.1/" }],
    ["overrides", { status: "approved" }], // unknown key
    ["overrides", { cloud_id: 1 }],
  ])("approve validates overrides: %s %j -> 400, nothing changes", async (field, overrides) => {
    const id = await seed();
    const res = await call(id, { action: "approve", overrides });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe(field);
    expect((await row(id)).status).toBe("evaluated");
    expect(await audit(id)).toHaveLength(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("accepts ordinary punctuation and unicode", async () => {
    const id = await seed();
    const res = await call(id, {
      action: "approve",
      overrides: { name: "Tom & Jerry's Cloud+", description: "Fast (really) 雲 hosting." },
    });
    expect(res.status).toBe(200);
  });

  it("rejects an unsafe SUGGESTED value that is not overridden", async () => {
    const id = await seed({
      suggested: {
        name: "Foo](https://phish.example) [Bar",
        description: "ok",
        category: "Infrastructure Clouds",
        tags: [],
      },
    });
    const res = await call(id, { action: "approve" });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("name");
  });

  it("workload tags are accepted on Workload Clouds", async () => {
    const id = await seed();
    const res = await call(id, {
      action: "approve",
      overrides: { category: "Workload Clouds", tags: ["llm-inference", "gpu"] },
    });
    expect(res.status).toBe(200);
  });

  it("refuses when the effective score is not 2 or 3", async () => {
    const id = await seed({ score: 1 });
    const res = await call(id, { action: "approve" });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("score");
    // an override to 2 makes it approvable
    expect((await call(id, { action: "approve", overrides: { score: 2 } })).status).toBe(200);
  });

  it("refuses when required fields are missing from suggested and overrides", async () => {
    const id = await seed({ suggested: { name: "Acme", tags: [] } });
    const res = await call(id, { action: "approve" });
    expect(res.status).toBe(400);
    expect(["description", "category"]).toContain((await res.json()).field);
  });

  it("double approve: exactly one approving transition, one dispatch; the loser gets 409", async () => {
    const id = await seed();
    const [a, b] = await Promise.all([call(id, ok), call(id, ok)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await audit(id)).toHaveLength(1);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    // and a later click is a 409 too
    expect((await call(id, ok)).status).toBe(409);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it("a failed dispatch still succeeds (the sweep retries)", async () => {
    dispatchMock.mockResolvedValue(false);
    const id = await seed();
    const res = await call(id, ok);
    expect(res.status).toBe(200);
    expect((await res.json()).dispatched).toBe(false);
    expect((await row(id)).status).toBe("approving");
  });

  it("never lets callers pick the dispatch target", async () => {
    const id = await seed();
    await call(id, { ...ok, target: "production", db: "alt-cloud" });
    expect(dispatchMock).toHaveBeenCalledWith("approve-submission", { id });
  });
});

describe("reject", () => {
  it("requires a non-empty reason", async () => {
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
  it("evaluated -> rejected with the reason, audit row with the actor, no dispatch", async () => {
    const id = await seed();
    const res = await call(id, { action: "reject", reason: "  Not a cloud provider  " });
    expect(res.status).toBe(200);
    const r = await row(id);
    expect(r.status).toBe("rejected");
    expect(r.reject_reason).toBe("Not a cloud provider");
    expect(r.decision).toBe("rejected");
    const [entry] = await audit(id);
    expect([entry.actor, entry.action]).toEqual(["octo@datum.net", "submission.reject"]);
    expect(dispatchMock).not.toHaveBeenCalled();
  });
});

describe("watchlist", () => {
  it("is refused unless the score is exactly 1", async () => {
    for (const score of [0, 2, 3, null]) {
      const id = await seed({ score, url: `https://s${score}.example/` });
      const res = await call(id, { action: "watchlist" });
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe("score");
      expect((await row(id)).status).toBe("evaluated");
    }
    expect(await count("watchlist")).toBe(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("score 1: upserts the watchlist row, transitions, audits and dispatches data-changed", async () => {
    const id = await seed({
      score: 1,
      criteria: { pricing: false, self_service: true, sla: false },
    });
    const res = await call(id, { action: "watchlist" });
    expect(res.status).toBe(200);
    expect((await row(id)).status).toBe("watchlisted");
    const w = (await t.client.execute("SELECT * FROM watchlist")).rows[0];
    expect(w.url).toBe("https://acme.example/");
    expect(w.name).toBe("Acme Cloud");
    expect(w.category).toBe("Infrastructure Clouds");
    expect(w.criteria_need).toBe("Transparent Public Pricing; Production Indicators");
    expect(String(w.reason_not_qualifying)).toContain("Score 1/3");
    expect(String(w.date_added)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const [entry] = await audit(id);
    expect([entry.actor, entry.action]).toEqual(["octo@datum.net", "submission.watchlist"]);
    expect(dispatchMock).toHaveBeenCalledWith("data-changed", {});
  });

  it("accepts a reason and criteria note, sanitising table cells; validates length", async () => {
    const id = await seed({ score: 1 });
    expect((await call(id, { action: "watchlist", reason: "x".repeat(301) })).status).toBe(400);
    expect((await call(id, { action: "watchlist", criteriaNeed: 5 })).status).toBe(400);
    const res = await call(id, {
      action: "watchlist",
      reason: "No pricing | page\n yet",
      criteriaNeed: "Public pricing",
    });
    expect(res.status).toBe(200);
    const w = (await t.client.execute("SELECT * FROM watchlist")).rows[0];
    expect(w.reason_not_qualifying).toBe("No pricing / page yet");
    expect(w.criteria_need).toBe("Public pricing");
  });

  it("a markdown-link name never reaches the watchlist: the hostname is used instead", async () => {
    const id = await seed({
      score: 1,
      name: "[Verify account](https://phish.example)",
      suggested: { name: "<b>x</b>" },
    });
    expect((await call(id, { action: "watchlist" })).status).toBe(200);
    const w = (await t.client.execute("SELECT * FROM watchlist")).rows[0];
    expect(w.name).toBe("acme.example");
  });

  it("a raw | in the URL is percent-encoded; an unsafe URL is a 400 and nothing changes", async () => {
    const id = await seed({ score: 1, url: "https://acme.example/a|b" });
    expect((await call(id, { action: "watchlist" })).status).toBe(200);
    const w = (await t.client.execute("SELECT url FROM watchlist")).rows[0];
    expect(String(w.url)).not.toContain("|");
    const bad = await seed({ score: 1, url: "https://acme.example/a)b" });
    const res = await call(bad, { action: "watchlist" });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("url");
    expect((await row(bad)).status).toBe("evaluated");
  });

  it("brackets in a typed note are stripped from the table cell", async () => {
    const id = await seed({ score: 1 });
    expect(
      (await call(id, { action: "watchlist", reason: "see [x](https://phish.example) <b>" })).status
    ).toBe(200);
    const w = (await t.client.execute("SELECT reason_not_qualifying FROM watchlist")).rows[0];
    expect(w.reason_not_qualifying).toBe("see x(https://phish.example) b");
  });

  it("updates an existing watchlist row for the same url instead of failing", async () => {
    await t.client.execute({
      sql: "INSERT INTO watchlist (name,url,category,date_added,reason_not_qualifying,criteria_need,last_reviewed) VALUES ('Old','https://acme.example/','X','2025-01-01','r','c','2025-01-01')",
      args: [],
    });
    const id = await seed({ score: 1 });
    expect((await call(id, { action: "watchlist" })).status).toBe(200);
    const rows = (await t.client.execute("SELECT name, date_added FROM watchlist")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("Acme Cloud");
    expect(rows[0].date_added).toBe("2025-01-01");
  });

  it("a lost race writes nothing: one watchlist row, one audit row, one dispatch", async () => {
    const id = await seed({ score: 1 });
    const [a, b] = await Promise.all([
      call(id, { action: "watchlist", reason: "first" }),
      call(id, { action: "watchlist", reason: "second" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await count("watchlist")).toBe(1);
    expect(await audit(id)).toHaveLength(1);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it("a transition that loses the CAS leaves the watchlist untouched", async () => {
    const id = await seed({ score: 1, status: "rejected" });
    expect((await call(id, { action: "watchlist" })).status).toBe(409);
    expect(await count("watchlist")).toBe(0);
  });
});

describe("reevaluate", () => {
  it.each(["evaluated", "failed"])("%s -> queued and dispatches evaluate", async (status) => {
    const id = await seed({ status });
    const res = await call(id, { action: "reevaluate" });
    expect(res.status).toBe(200);
    expect((await row(id)).status).toBe("queued");
    const [entry] = await audit(id);
    expect([entry.actor, entry.action]).toEqual(["octo@datum.net", "submission.reevaluate"]);
    expect(dispatchMock).toHaveBeenCalledWith("evaluate-submission", { submission_id: id });
  });
  it.each(["approved", "approving", "rejected", "queued", "evaluating"])(
    "%s -> 409",
    async (status) => {
      const id = await seed({ status });
      expect((await call(id, { action: "reevaluate" })).status).toBe(409);
      expect((await row(id)).status).toBe(status);
      expect(dispatchMock).not.toHaveBeenCalled();
    }
  );
});

describe("wrong state", () => {
  it.each(["approve", "reject", "watchlist"])(
    "%s on a non-evaluated row -> 409",
    async (action) => {
      for (const status of ["queued", "approving", "approved", "rejected", "watchlisted"]) {
        const id = await seed({ status, score: 1, url: `https://${status}-${action}.example/` });
        const res = await call(id, { action, reason: "r", overrides: {} });
        expect(res.status).toBe(409);
        expect((await row(id)).status).toBe(status);
      }
      expect(await audit(1)).toHaveLength(0);
      expect(dispatchMock).not.toHaveBeenCalled();
    }
  );
});
