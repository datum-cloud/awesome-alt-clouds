import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("./dispatch", () => ({
  dispatch: (...a: unknown[]) => dispatchMock(...a),
}));

import { POST } from "../../pages/api/submissions";

let t: TestDb;
const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "IP_HASH_SALT", "TURNSTILE_SECRET"] as const;
const saved: Record<string, string | undefined> = {};
let turnstileOk = true;

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  process.env.IP_HASH_SALT = "salt";
  process.env.TURNSTILE_SECRET = "sekret";
  turnstileOk = true;
  dispatchMock.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ success: turnstileOk })))
  );
  resetDb();
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
});

function call(body: unknown, ip = "1.2.3.4", raw?: string) {
  const request = new Request("http://localhost/api/submissions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: raw ?? JSON.stringify(body),
  });
  return POST({ request, clientAddress: "9.9.9.9" } as unknown as Parameters<typeof POST>[0]);
}
const count = async (table: string) =>
  Number((await t.client.execute(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);

describe("POST /api/submissions", () => {
  it("happy path stores queued rows, dispatches, returns 201 with token", async () => {
    const res = await call({
      urls: ["https://a.example.com", "https://b.example.com/x", "https://a.example.com"],
      notes: "hi",
      turnstileToken: "tok",
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.json();
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.statusUrl).toContain(`submit/status/${body.token}`);
    const rows = (await t.client.execute("SELECT url, status FROM submissions ORDER BY id")).rows;
    expect(rows.map((r) => [r.url, r.status])).toEqual([
      ["https://a.example.com/", "queued"],
      ["https://b.example.com/x", "queued"],
    ]);
    const batch = (await t.client.execute("SELECT ip_hash FROM submission_batches")).rows[0];
    expect(String(batch.ip_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(dispatchMock).toHaveBeenCalledWith("evaluate-submission", {
      batch_id: expect.any(Number),
    });
  });

  it("oversized body -> 413 no-store, nothing stored, turnstile not called", async () => {
    const fetchMock = vi.mocked(fetch);
    const big = { urls: ["https://a.example.com"], turnstileToken: "t", notes: "x".repeat(70_000) };
    const res = await call(big);
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    // chunked / no content-length: stream is capped too
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("x".repeat(70_000)));
        c.close();
      },
    });
    const req = new Request("http://localhost/api/submissions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res2 = await POST({ request: req, clientAddress: "9.9.9.9" } as unknown as Parameters<
      typeof POST
    >[0]);
    expect(res2.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await count("submissions")).toBe(0);
  });

  it("honeypot filled -> 201 but nothing stored", async () => {
    const res = await call({ urls: ["https://a.example.com"], turnstileToken: "t", website: "x" });
    expect(res.status).toBe(201);
    expect((await res.json()).token).toBeTruthy();
    expect(await count("submissions")).toBe(0);
    expect(await count("submission_batches")).toBe(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("11 urls -> 400", async () => {
    const urls = Array.from({ length: 11 }, (_, i) => `https://s${i}.example.com`);
    const res = await call({ urls, turnstileToken: "t" });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("urls");
  });

  it("unsafe url -> 400, nothing stored", async () => {
    const res = await call({ urls: ["http://169.254.169.254"], turnstileToken: "t" });
    expect(res.status).toBe(400);
    expect(await count("submissions")).toBe(0);
  });

  it("bad json / missing fields -> 400", async () => {
    expect((await call(null, "1.1.1.1", "{nope")).status).toBe(400);
    expect((await call({ turnstileToken: "t" })).status).toBe(400);
    expect((await call({ urls: ["https://a.example.com"] })).status).toBe(400);
    const long = { urls: ["https://a.example.com"], turnstileToken: "t", notes: "x".repeat(2001) };
    expect((await call(long)).status).toBe(400);
  });

  it("failed turnstile -> 400, nothing stored", async () => {
    turnstileOk = false;
    const res = await call({ urls: ["https://a.example.com"], turnstileToken: "t" });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("turnstileToken");
    expect(await count("submissions")).toBe(0);
  });

  it("listed url -> 409 duplicate with cloud", async () => {
    await t.client.execute(
      "INSERT INTO clouds (slug, name, url, description, score, unverified, category, date_added) VALUES ('fly-io','Fly.io','https://fly.io/','Run apps.',3,0,'Workload Cloud','2024-01-01')"
    );
    const res = await call({ urls: ["https://www.fly.io/docs"], turnstileToken: "t" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({
      error: "duplicate",
      url: "https://www.fly.io/docs",
      cloud: { name: "Fly.io", slug: "fly-io", url: "https://fly.io/" },
    });
    expect(await count("submissions")).toBe(0);
  });

  it("6th batch from one ip in an hour -> 429; other ip unaffected", async () => {
    for (let i = 0; i < 5; i++) {
      const r = await call({ urls: [`https://n${i}.example.com`], turnstileToken: "t" }, "5.5.5.5");
      expect(r.status).toBe(201);
    }
    const blocked = await call({ urls: ["https://z.example.com"], turnstileToken: "t" }, "5.5.5.5");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("cache-control")).toBe("private, no-store");
    const other = await call({ urls: ["https://z.example.com"], turnstileToken: "t" }, "6.6.6.6");
    expect(other.status).toBe(201);
  });

  it("a failed dispatch does not fail the request", async () => {
    dispatchMock.mockResolvedValueOnce(false);
    const res = await call({ urls: ["https://a.example.com"], turnstileToken: "t" });
    expect(res.status).toBe(201);
  });

  it("missing IP_HASH_SALT -> generic 500 without config detail", async () => {
    delete process.env.IP_HASH_SALT;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call({ urls: ["https://a.example.com"], turnstileToken: "t" });
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(await res.text()).not.toMatch(/salt/i);
    expect(await count("submissions")).toBe(0);
  });
});
