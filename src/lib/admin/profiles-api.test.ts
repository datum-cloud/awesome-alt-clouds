import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { clearCache } from "../data/cache";
import { getProfile } from "../data/profiles";
import { signSession } from "./session";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("../intake/dispatch", () => ({
  dispatch: (...a: unknown[]) => dispatchMock(...a),
}));

import { POST } from "../../pages/api/awesome/profiles/[slug]";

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
  resetDb();
  clearCache();
  const r = await t.client.execute(
    "INSERT INTO clouds (slug, name, url, description, score, category, date_added) VALUES ('turbo','Turbo','https://turbo.example/','d',3,'Workload Clouds','2026-01-01') RETURNING id"
  );
  cloudId = Number(r.rows[0].id);
  await t.client.execute({
    sql: "INSERT INTO profiles (cloud_id, status, updated_at) VALUES (?, 'draft', '2026-01-01T00:00:00Z')",
    args: [cloudId],
  });
  await t.client.execute(
    "INSERT INTO clouds (slug, name, url, description, score, category, date_added) VALUES ('bare','Bare','https://bare.example/','d',3,'Workload Clouds','2026-01-01')"
  );
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
  clearCache();
});

const cookie = (login = "octo@datum.net") =>
  `admin_session=${signSession({ sub: `jc:${login}`, email: login, exp: Math.floor(Date.now() / 1000) + 600 })}`;
function call(
  slug: string,
  body: unknown,
  opts: { login?: string | null; origin?: string | null; raw?: string } = {}
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.login !== null) headers.cookie = cookie(opts.login ?? "octo@datum.net");
  if (opts.origin !== null) headers.origin = opts.origin ?? SITE;
  const request = new Request(`${SITE}/api/awesome/profiles/${slug}`, {
    method: "POST",
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
  return POST({ request, params: { slug } } as unknown as Parameters<typeof POST>[0]);
}
const profile = async () =>
  (await t.client.execute({ sql: "SELECT * FROM profiles WHERE cloud_id = ?", args: [cloudId] }))
    .rows[0];
const audits = async () => (await t.client.execute("SELECT * FROM audit_log ORDER BY id")).rows;

describe("POST /api/awesome/profiles/[slug]", () => {
  it("profile toggle writes audit and invalidates cache", async () => {
    // prime the in-process cache with the draft state
    expect((await getProfile("turbo"))?.data.status).toBe("draft");
    const res = await call("turbo", { status: "reviewed" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toMatchObject({ ok: true, status: "reviewed", changed: true });
    const p = await profile();
    expect(p.status).toBe("reviewed");
    expect(p.updated_at).not.toBe("2026-01-01T00:00:00Z");
    const [a] = await audits();
    expect([a.actor, a.action, a.target_type, Number(a.target_id)]).toEqual([
      "octo@datum.net",
      "profile.status",
      "profile",
      cloudId,
    ]);
    expect(JSON.parse(String(a.payload))).toMatchObject({
      slug: "turbo",
      from: "draft",
      to: "reviewed",
    });
    // the very next read already sees the new status (cache dropped)
    expect((await getProfile("turbo"))?.data.status).toBe("reviewed");
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("can flip back to draft", async () => {
    await call("turbo", { status: "reviewed" });
    expect((await call("turbo", { status: "draft" })).status).toBe(200);
    expect((await profile()).status).toBe("draft");
    expect(await audits()).toHaveLength(2);
  });

  it("unchanged status is a 200 no-op: changed=false, no audit row, updated_at untouched", async () => {
    const res = await call("turbo", { status: "draft" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: "draft", changed: false });
    expect(await audits()).toHaveLength(0);
    expect((await profile()).updated_at).toBe("2026-01-01T00:00:00Z");
  });

  it("whitelists the status", async () => {
    for (const status of ["published", "", 1, null, undefined, "Reviewed"]) {
      const res = await call("turbo", { status });
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe("status");
    }
    expect((await profile()).status).toBe("draft");
    expect(await audits()).toHaveLength(0);
  });

  it("404 for an unknown slug, a cloud without a profile, or a malformed slug", async () => {
    expect((await call("nope", { status: "reviewed" })).status).toBe(404);
    expect((await call("bare", { status: "reviewed" })).status).toBe(404);
    expect((await call("Bad_Slug!", { status: "reviewed" })).status).toBe(404);
    expect(await audits()).toHaveLength(0);
  });

  it("401 / 403 for non-admins and cross-origin posts", async () => {
    expect((await call("turbo", { status: "reviewed" }, { login: null })).status).toBe(401);
    expect(
      (await call("turbo", { status: "reviewed" }, { login: "mallory@evil.example" })).status
    ).toBe(403);
    expect(
      (await call("turbo", { status: "reviewed" }, { origin: "https://evil.example" })).status
    ).toBe(403);
    expect((await profile()).status).toBe("draft");
  });

  it("400 for bad JSON, 413 for an oversized body", async () => {
    expect((await call("turbo", null, { raw: "{nope" })).status).toBe(400);
    expect((await call("turbo", { status: "x".repeat(70_000) })).status).toBe(413);
  });
});
