import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { clearCache } from "../data/cache";
import { getClouds } from "../data/clouds";
import { getProfile } from "../data/profiles";
import { signSession } from "./session";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("../intake/dispatch", () => ({
  dispatch: (...a: unknown[]) => dispatchMock(...a),
}));

import { POST } from "../../pages/api/admin/profiles/[slug]/delete";

const SITE = "https://www.alt-cloud.org";
const TS = "2026-01-01T00:00:00Z";
let t: TestDb;
let id = 0;
let sid = 0;

beforeEach(async () => {
  vi.stubEnv("SESSION_SECRET", "s".repeat(40));
  vi.stubEnv("ADMIN_EMAIL_DOMAINS", "datum.net");
  vi.stubEnv("ADMIN_AUTH_MODE", "");
  vi.stubEnv("DATA_ENV", "");
  t = await createTestDb();
  vi.stubEnv("TURSO_DATABASE_URL", t.url);
  resetDb();
  clearCache();
  dispatchMock.mockReset();
  dispatchMock.mockResolvedValue(true);
  id = Number(
    (
      await t.client.execute({
        sql: "INSERT INTO clouds (slug, name, url, description, score, category, date_added, updated_at) VALUES ('turbo','Turbo','https://turbo.example/','Runs things.',3,'Workload Clouds','2026-01-01',?) RETURNING id",
        args: [TS],
      })
    ).rows[0].id
  );
  await t.client.execute(
    "INSERT INTO clouds (slug, name, url, description, score, category, date_added) VALUES ('other','Other','https://other.example/','Stays.',3,'Service Clouds','2026-01-01')"
  );
  await t.client.execute({
    sql: "INSERT INTO cloud_tags (cloud_id, tag, position) VALUES (?, 'gpu', 0)",
    args: [id],
  });
  await t.client.execute({
    sql: "INSERT INTO profiles (cloud_id, status, tagline) VALUES (?, 'reviewed', 'Fast')",
    args: [id],
  });
  await t.client.execute({
    sql: "INSERT INTO profile_updates (cloud_id, date, kind, title, body) VALUES (?, '2026-01-01', 'news', 'U', 'b')",
    args: [id],
  });
  sid = Number(
    (
      await t.client.execute({
        sql: "INSERT INTO submissions (url, name, score, status, cloud_id, evaluated_at) VALUES ('https://turbo.example/', 'Turbo', 3, 'approved', ?, ?) RETURNING id",
        args: [id, TS],
      })
    ).rows[0].id
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetDb();
  clearCache();
});

const cookie = () =>
  `admin_session=${signSession({ sub: "jc:octo@datum.net", email: "octo@datum.net", exp: Math.floor(Date.now() / 1000) + 600 })}`;
function call(slug: string, body: unknown, opts: { login?: boolean; origin?: string } = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin: opts.origin ?? SITE,
  };
  if (opts.login !== false) headers.cookie = cookie();
  const request = new Request(`${SITE}/api/admin/profiles/${slug}/delete`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return POST({ request, params: { slug } } as unknown as Parameters<typeof POST>[0]);
}
const count = async (sql: string) =>
  Number((await t.client.execute({ sql, args: [id] })).rows[0].n);
const ok = { confirm: "turbo", cloudUpdatedAt: TS };
async function graduation(status: string) {
  await t.client.execute({
    sql: "INSERT INTO graduation_requests (cloud_id, token, source, status, created_at) VALUES (?, ?, 'form', ?, ?)",
    args: [id, `tok-${status}`, status, TS],
  });
}

describe("POST /api/admin/profiles/[slug]/delete", () => {
  it("deletes the cloud and everything hanging off it, keeps the submission, audits, dispatches", async () => {
    await graduation("rejected");
    expect((await getClouds()).map((c) => c.slug)).toContain("turbo"); // prime the cache
    const res = await call("turbo", ok);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, slug: "turbo", dispatched: true });
    for (const table of [
      "clouds WHERE id",
      "cloud_tags WHERE cloud_id",
      "profiles WHERE cloud_id",
      "profile_updates WHERE cloud_id",
      "graduation_requests WHERE cloud_id",
    ]) {
      expect(await count(`SELECT count(*) AS n FROM ${table} = ?`), table).toBe(0);
    }
    const [s] = (
      await t.client.execute({
        sql: "SELECT status, cloud_id FROM submissions WHERE id = ?",
        args: [sid],
      })
    ).rows;
    expect([s.status, s.cloud_id]).toEqual(["approved", null]);
    expect(await count("SELECT count(*) AS n FROM clouds WHERE id != ?")).toBe(1); // other cloud kept
    const [a] = (await t.client.execute("SELECT * FROM audit_log")).rows;
    expect([a.action, a.actor, Number(a.target_id)]).toEqual([
      "cloud.delete",
      "octo@datum.net",
      id,
    ]);
    const prev = JSON.parse(String(a.payload)).previous;
    expect(prev.cloud.name).toBe("Turbo");
    expect(prev.tags).toEqual(["gpu"]);
    expect(prev.profile.tagline).toBe("Fast");
    expect(prev.updates).toHaveLength(1);
    expect(prev.graduations).toHaveLength(1);
    expect(dispatchMock).toHaveBeenCalledWith("data-changed", {});
    expect((await getClouds()).map((c) => c.slug)).not.toContain("turbo"); // cache dropped
    expect(await getProfile("turbo")).toBeUndefined();
  });

  it("needs the typed slug", async () => {
    for (const confirm of [undefined, "", "Turbo", "other"]) {
      const res = await call("turbo", { ...ok, confirm });
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe("confirm");
    }
    expect(await count("SELECT count(*) AS n FROM clouds WHERE id = ?")).toBe(1);
  });

  it("409 when the cloud changed since the page was shown, or a graduation is open", async () => {
    expect((await call("turbo", { ...ok, cloudUpdatedAt: "2025-01-01T00:00:00Z" })).status).toBe(
      409
    );
    await graduation("evaluated");
    const res = await call("turbo", ok);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/graduation/);
    expect(await count("SELECT count(*) AS n FROM clouds WHERE id = ?")).toBe(1);
    expect((await t.client.execute("SELECT * FROM audit_log")).rows).toHaveLength(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("deletes a cloud without a profile too", async () => {
    const db = await getDb();
    await db.execute({ sql: "DELETE FROM profiles WHERE cloud_id = ?", args: [id] });
    expect((await call("turbo", ok)).status).toBe(200);
    expect(await count("SELECT count(*) AS n FROM clouds WHERE id = ?")).toBe(0);
  });

  it("404 unknown or malformed slug, 401/403 auth", async () => {
    expect((await call("nope", { ...ok, confirm: "nope" })).status).toBe(404);
    expect((await call("Bad_Slug", { ...ok, confirm: "Bad_Slug" })).status).toBe(404);
    expect((await call("turbo", ok, { login: false })).status).toBe(401);
    expect((await call("turbo", ok, { origin: "https://evil.example" })).status).toBe(403);
    expect(await count("SELECT count(*) AS n FROM clouds WHERE id = ?")).toBe(1);
  });
});
