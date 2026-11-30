import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("./dispatch", () => ({
  dispatch: (...a: unknown[]) => dispatchMock(...a),
}));

import { OPTIONS, POST } from "../../pages/api/graduation-requests";

const EXT = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
let t: TestDb;
const KEYS = [
  "TURSO_DATABASE_URL",
  "DATA_ENV",
  "IP_HASH_SALT",
  "TURNSTILE_SECRET",
  "EXTENSION_ORIGINS",
] as const;
const saved: Record<string, string | undefined> = {};
let turnstileOk = true;

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  process.env.IP_HASH_SALT = "salt";
  process.env.TURNSTILE_SECRET = "sekret";
  process.env.EXTENSION_ORIGINS = ` ${EXT} , *, , chrome-extension://zzzz `;
  turnstileOk = true;
  dispatchMock.mockReset();
  dispatchMock.mockResolvedValue(true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ success: turnstileOk })))
  );
  resetDb();
  for (const [slug, name, unverified] of [
    ["turbo", "Turbo", 1],
    ["fly-io", "Fly.io", 0],
  ] as const) {
    await t.client.execute({
      sql: "INSERT INTO clouds (slug, name, url, description, score, unverified, category, date_added) VALUES (?,?,?,?,2,?,'Workload Clouds','2026-01-01')",
      args: [slug, name, `https://${slug}.example.com/`, "Does things.", unverified],
    });
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
});

interface CallOpts {
  ip?: string;
  origin?: string | null;
  raw?: string;
}
function call(body: unknown, opts: CallOpts = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-forwarded-for": opts.ip ?? "1.2.3.4",
  };
  if (opts.origin) headers.origin = opts.origin;
  const request = new Request("http://localhost/api/graduation-requests", {
    method: "POST",
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
  return POST({ request, clientAddress: "9.9.9.9" } as unknown as Parameters<typeof POST>[0]);
}
const base = { slug: "turbo", turnstileToken: "tok" };
const count = async (table = "graduation_requests") =>
  Number((await t.client.execute(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
const turnstileCalls = () => vi.mocked(fetch).mock.calls.length;

describe("POST /api/graduation-requests", () => {
  it("happy path stores a queued form request, dispatches, returns 201 with token", async () => {
    const res = await call({
      ...base,
      reason: "Pricing is public now.",
      evidence: "https://turbo.example.com/pricing",
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const body = await res.json();
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.statusUrl).toContain(`graduate/status/${body.token}`);
    const row = (await t.client.execute("SELECT * FROM graduation_requests")).rows[0];
    expect(row).toMatchObject({
      status: "queued",
      source: "form",
      reason: "Pricing is public now.",
      evidence: "https://turbo.example.com/pricing",
    });
    expect(String(row.ip_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(dispatchMock).toHaveBeenCalledWith("evaluate-graduation", { id: Number(row.id) });
  });

  it("rejects verified cloud with 404", async () => {
    const verified = await call({ ...base, slug: "fly-io" });
    const unknown = await call({ ...base, slug: "no-such-cloud" });
    expect(verified.status).toBe(404);
    expect(unknown.status).toBe(404);
    // one generic body: the endpoint is not an oracle for which slugs exist
    expect(await verified.json()).toEqual(await unknown.json());
    expect(verified.headers.get("cache-control")).toBe("private, no-store");
    expect(await count()).toBe(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("extension origin skips turnstile and gets CORS header (exact origin, Vary)", async () => {
    const res = await call({ slug: "turbo" }, { origin: EXT });
    expect(res.status).toBe(201);
    expect(res.headers.get("access-control-allow-origin")).toBe(EXT);
    expect(res.headers.get("vary")).toMatch(/Origin/i);
    expect(turnstileCalls()).toBe(0);
    expect((await t.client.execute("SELECT source FROM graduation_requests")).rows[0].source).toBe(
      "extension"
    );
    // error responses carry the grant too, so the extension can read them
    const bad = await call({ slug: "turbo", reason: "x".repeat(2000) }, { origin: EXT });
    expect(bad.status).toBe(400);
    expect(bad.headers.get("access-control-allow-origin")).toBe(EXT);
  });

  it("non-extension origin gets no CORS grant and needs turnstile", async () => {
    const res = await call({ slug: "turbo" }, { origin: "https://evil.example" });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("turnstileToken");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("vary")).toMatch(/Origin/i);
    const ok = await call(base, { origin: "https://evil.example" });
    expect(ok.status).toBe(201);
    expect(ok.headers.get("access-control-allow-origin")).toBeNull();
    expect((await t.client.execute("SELECT source FROM graduation_requests")).rows[0].source).toBe(
      "form"
    );
  });

  it("wildcard, empty and near-miss entries in EXTENSION_ORIGINS never match", async () => {
    for (const origin of ["*", "null", "chrome-extension://abcdefghijklmnopabcdefghijklmno"]) {
      const res = await call({ slug: "turbo" }, { origin });
      expect(res.status).toBe(400);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
    const none = await call({ slug: "turbo" }); // no Origin header at all
    expect(none.status).toBe(400);
    process.env.EXTENSION_ORIGINS = "";
    const off = await call({ slug: "turbo" }, { origin: EXT });
    expect(off.status).toBe(400);
  });

  it("the extension bypass skips turnstile only: rate limit, status check, cap, validation apply", async () => {
    const opts = { origin: EXT, ip: "7.7.7.7" };
    expect((await call({ slug: "fly-io" }, opts)).status).toBe(404);
    expect((await call({ slug: "turbo", evidence: "http://localhost/x" }, opts)).status).toBe(400);
    // Hits so far: the 404 (the 400 above is rejected before the limiter). Four more creates
    // (finished each time so the per-cloud cap is not what stops us) make the 5th hit.
    for (let i = 0; i < 4; i++) {
      expect((await call({ slug: "turbo" }, opts)).status).toBe(201);
      await t.client.execute("UPDATE graduation_requests SET status = 'rejected'");
    }
    const blocked = await call({ slug: "turbo" }, opts);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("access-control-allow-origin")).toBe(EXT);
  });

  it("4th open request -> 409; finished requests do not count", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await call(base, { ip: `10.0.0.${i}` })).status).toBe(201);
    }
    const fourth = await call(base, { ip: "10.0.0.9" });
    expect(fourth.status).toBe(409);
    expect(fourth.headers.get("cache-control")).toBe("private, no-store");
    expect(await count()).toBe(3);
    await t.client.execute("UPDATE graduation_requests SET status = 'rejected' WHERE id = 1");
    expect((await call(base, { ip: "10.0.0.10" })).status).toBe(201);
    expect(await count()).toBe(4);
  });

  it("the open-request cap holds under concurrency", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => call(base, { ip: `20.0.0.${i}` }))
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect(await count()).toBe(3);
  });

  it("6th request from one ip in an hour -> 429; other ip unaffected", async () => {
    // (a different cloud per request would dodge the cap; the cap is per cloud, so reject
    // earlier requests first to keep the cloud below it)
    for (let i = 0; i < 5; i++) {
      const r = await call(base, { ip: "5.5.5.5" });
      expect(r.status).toBe(i < 3 ? 201 : 409);
    }
    const blocked = await call(base, { ip: "5.5.5.5" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("cache-control")).toBe("private, no-store");
    await t.client.execute("UPDATE graduation_requests SET status = 'rejected'");
    expect((await call(base, { ip: "6.6.6.6" })).status).toBe(201);
  });

  it("addresses in one IPv6 /64 share the per-client limit; another /64 does not", async () => {
    for (let i = 0; i < 5; i++) {
      await call({ slug: "fly-io" }, { ip: `2001:db8:1:2::${i + 1}`, origin: EXT });
    }
    const blocked = await call({ slug: "fly-io" }, { ip: "2001:db8:1:2:aaaa::9", origin: EXT });
    expect(blocked.status).toBe(429);
    const other = await call({ slug: "fly-io" }, { ip: "2001:db8:1:3::1", origin: EXT });
    expect(other.status).toBe(404);
  });

  it("extension (Turnstile-skipped) requests share a global hourly cap of 30 -> 429", async () => {
    for (let i = 0; i < 30; i++) {
      const r = await call({ slug: "fly-io" }, { ip: `30.0.${i}.1`, origin: EXT });
      expect(r.status).toBe(404);
    }
    const capped = await call({ slug: "fly-io" }, { ip: "31.0.0.1", origin: EXT });
    expect(capped.status).toBe(429);
    expect(capped.headers.get("access-control-allow-origin")).toBe(EXT);
    // form requests (Turnstile) are not counted against the extension bucket
    expect((await call({ ...base, slug: "fly-io" }, { ip: "32.0.0.1" })).status).toBe(404);
  });

  it("oversized body -> 413 no-store, nothing stored, turnstile not called", async () => {
    const res = await call({ ...base, reason: "x".repeat(70_000) });
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("x".repeat(70_000)));
        c.close();
      },
    });
    const req = new Request("http://localhost/api/graduation-requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res2 = await POST({ request: req, clientAddress: "9.9.9.9" } as unknown as Parameters<
      typeof POST
    >[0]);
    expect(res2.status).toBe(413);
    expect(turnstileCalls()).toBe(0);
    expect(await count()).toBe(0);
  });

  it("bad json / shape / slug -> 400", async () => {
    expect((await call(null, { raw: "{nope" })).status).toBe(400);
    expect((await call(null, { raw: "[]" })).status).toBe(400);
    expect((await call({ turnstileToken: "t" })).status).toBe(400);
    expect((await call({ slug: 5, turnstileToken: "t" })).status).toBe(400);
    expect((await call({ slug: "../etc", turnstileToken: "t" })).status).toBe(400);
    expect((await call({ slug: "x".repeat(200), turnstileToken: "t" })).status).toBe(400);
    expect((await call({ slug: "turbo" })).status).toBe(400); // no turnstile token
  });

  it("failed turnstile -> 400 and nothing stored", async () => {
    turnstileOk = false;
    const res = await call(base);
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("turnstileToken");
    expect(await count()).toBe(0);
  });

  it("validates reason: type, length, control characters", async () => {
    for (const reason of [5, "x".repeat(1001), "bad\u0000text", "line break"]) {
      const res = await call({ ...base, reason });
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe("reason");
    }
    const ok = await call({ ...base, reason: "Multi\nline <b>reason</b> [ok]" });
    expect(ok.status).toBe(201);
    expect((await t.client.execute("SELECT reason FROM graduation_requests")).rows[0].reason).toBe(
      "Multi\nline <b>reason</b> [ok]"
    );
  });

  it("evidence must be a public http(s) URL (SSRF rules)", async () => {
    for (const evidence of [
      "http://169.254.169.254/latest",
      "http://localhost/x",
      "http://127.0.0.1/",
      "http://[::1]/",
      "http://intranet.internal/",
      "https://user:pw@turbo.example.com/",
      "ftp://turbo.example.com/",
      "javascript:alert(1)",
      "https://turbo.example.com:8443/",
      "https://turbo.example.com/a)b",
      "not a url",
      "x".repeat(3000),
      42,
    ]) {
      const res = await call({ ...base, evidence });
      expect(res.status, String(evidence)).toBe(400);
      expect((await res.json()).field).toBe("evidence");
    }
    expect(await count()).toBe(0);
    const ok = await call({ ...base, evidence: "https://turbo.example.com/pricing" });
    expect(ok.status).toBe(201);
  });

  it("empty reason/evidence are stored as null", async () => {
    expect((await call({ ...base, reason: "  ", evidence: "" })).status).toBe(201);
    const row = (await t.client.execute("SELECT reason, evidence FROM graduation_requests"))
      .rows[0];
    expect(row.reason).toBeNull();
    expect(row.evidence).toBeNull();
  });

  it("honeypot filled -> 201 but nothing stored", async () => {
    const res = await call({ ...base, website: "x" });
    expect(res.status).toBe(201);
    expect(await count()).toBe(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("a failed dispatch does not fail the request", async () => {
    dispatchMock.mockResolvedValueOnce(false);
    expect((await call(base)).status).toBe(201);
    dispatchMock.mockRejectedValueOnce(new Error("boom"));
    expect((await call(base, { ip: "2.2.2.2" })).status).toBe(201);
  });

  it("missing IP_HASH_SALT -> generic 500 without config detail", async () => {
    delete process.env.IP_HASH_SALT;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(base);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(await res.text()).not.toMatch(/salt/i);
    expect(await count()).toBe(0);
  });
});

describe("OPTIONS /api/graduation-requests", () => {
  const preflight = (origin: string | null) =>
    OPTIONS({
      request: new Request("http://localhost/api/graduation-requests", {
        method: "OPTIONS",
        headers: {
          ...(origin ? { origin } : {}),
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      }),
    } as unknown as Parameters<typeof OPTIONS>[0]);

  it("answers the preflight for the extension origin with exactly that origin", async () => {
    const res = await preflight(EXT);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(EXT);
    expect(res.headers.get("access-control-allow-methods")).toMatch(/POST/);
    expect(res.headers.get("access-control-allow-headers")).toMatch(/content-type/i);
    expect(res.headers.get("access-control-max-age")).toBeTruthy();
    expect(res.headers.get("vary")).toMatch(/Origin/i);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("grants nothing to any other origin", async () => {
    for (const origin of ["https://evil.example", "*", null]) {
      const res = await preflight(origin);
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("access-control-allow-methods")).toBeNull();
    }
  });
});
