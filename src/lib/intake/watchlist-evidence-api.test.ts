import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";

vi.mock("./altcha", () => ({
  verifyAltcha: (p: string) => altchaMock(p),
}));

import { POST } from "../../pages/api/watchlist/[id]/evidence";

let t: TestDb;
let wid = 0;
const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "IP_HASH_SALT", "ALTCHA_HMAC_KEY"] as const;
const saved: Record<string, string | undefined> = {};
let altchaOk = true;
const altchaMock = vi.fn<(payload: string) => Promise<boolean>>(async () => altchaOk);

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  process.env.IP_HASH_SALT = "salt";
  altchaOk = true;
  altchaMock.mockClear();
  resetDb();
  const r = await t.client.execute(
    "INSERT INTO watchlist (name, url, category, date_added, reason_not_qualifying, criteria_need, last_reviewed) VALUES ('Acme','https://acme.example/','X','2026-01-01','r','c','2026-01-02') RETURNING id"
  );
  wid = Number(r.rows[0].id);
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
});

function call(id: string | number, body: unknown, opts: { ip?: string; raw?: string } = {}) {
  const request = new Request(`http://localhost/api/watchlist/${id}/evidence`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": opts.ip ?? "1.2.3.4" },
    body: opts.raw ?? JSON.stringify(body),
  });
  return POST({
    request,
    clientAddress: "9.9.9.9",
    params: { id: String(id) },
  } as unknown as Parameters<typeof POST>[0]);
}
const base = { note: "Pricing page is public now.", altcha: "tok" };
const count = async () =>
  Number((await t.client.execute("SELECT count(*) AS n FROM watchlist_evidence")).rows[0].n);

describe("POST /api/watchlist/[id]/evidence", () => {
  it("stores evidence as new with an ip hash only, 201, no-store, no CORS", async () => {
    const res = await call(wid, { ...base, evidenceUrl: "https://acme.example/pricing" });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const row = (await t.client.execute("SELECT * FROM watchlist_evidence")).rows[0];
    expect(row).toMatchObject({
      watchlist_id: wid,
      status: "new",
      note: "Pricing page is public now.",
      evidence_url: "https://acme.example/pricing",
    });
    expect(String(row.ip_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain("1.2.3.4");
  });

  it("evidence requires note", async () => {
    for (const note of [undefined, "", "   ", 5, null]) {
      const res = await call(wid, { ...base, note });
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe("note");
    }
    expect(await count()).toBe(0);
  });

  it.each(["a\u0000b", "a‮b", "x".repeat(1001)])("rejects bad note %j", async (note) => {
    expect((await call(wid, { ...base, note })).status).toBe(400);
    expect(await count()).toBe(0);
  });

  it.each(["javascript:alert(1)", "http://127.0.0.1/", "https://u:p@acme.example/", 5])(
    "rejects bad evidenceUrl %j",
    async (evidenceUrl) => {
      const res = await call(wid, { ...base, evidenceUrl });
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe("evidenceUrl");
    }
  );

  it("evidence unknown watchlist id 404 (also malformed ids)", async () => {
    expect((await call(9999, base)).status).toBe(404);
    for (const bad of ["abc", "0", "-1", "1.5", "1e3"]) {
      expect((await call(bad, base)).status).toBe(404);
    }
    expect(await count()).toBe(0);
  });

  it("requires a valid ALTCHA token", async () => {
    expect((await call(wid, { note: "x" })).status).toBe(400);
    altchaOk = false;
    expect((await call(wid, base)).status).toBe(400);
    expect(await count()).toBe(0);
  });

  it("evidence rate-limited after 10 per ip per hour", async () => {
    for (let i = 0; i < 10; i++) {
      // stay under the per-row open cap by marking rows reviewed
      expect((await call(wid, base)).status).toBe(201);
      await t.client.execute("UPDATE watchlist_evidence SET status = 'dismissed'");
    }
    expect((await call(wid, base)).status).toBe(429);
    expect((await call(wid, base, { ip: "5.6.7.8" })).status).toBe(201);
  });

  it("honeypot returns a fake 201 and stores nothing", async () => {
    const res = await call(wid, { ...base, website: "http://spam.example" });
    expect(res.status).toBe(201);
    expect(await count()).toBe(0);
    expect(altchaMock).not.toHaveBeenCalled();
  });

  it("caps open evidence per row (409) even under concurrency", async () => {
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => call(wid, base, { ip: `10.0.0.${i}` }))
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(20);
    expect(statuses.filter((s) => s === 409)).toHaveLength(10);
    expect(await count()).toBe(20);
    // reviewed items free a slot
    await t.client.execute("UPDATE watchlist_evidence SET status = 'dismissed' WHERE id = 1");
    expect((await call(wid, base, { ip: "7.7.7.7" })).status).toBe(201);
  });

  it("413 for an oversized body, 400 for bad JSON", async () => {
    expect((await call(wid, { ...base, note: "x".repeat(70_000) })).status).toBe(413);
    expect((await call(wid, null, { raw: "{nope" })).status).toBe(400);
    expect((await call(wid, null, { raw: "[1]" })).status).toBe(400);
  });

  it("generic 500 when the database fails", async () => {
    await t.client.execute("DROP TABLE watchlist_evidence");
    const res = await call(wid, base);
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toMatch(/watchlist_evidence|SQL/i);
  });
});
