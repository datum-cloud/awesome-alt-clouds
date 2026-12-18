import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { clearCache } from "../data/cache";
import { getProfile } from "../data/profiles";
import { signSession } from "./session";
import type { ProfileRow } from "../intake/approve/profile";

const buildMock = vi.fn<(...a: unknown[]) => Promise<ProfileRow | null>>();
vi.mock("../intake/approve/profile", async (orig) => ({
  ...(await orig<typeof import("../intake/approve/profile")>()),
  buildProfile: (...a: unknown[]) => buildMock(...a),
}));

import { POST } from "../../pages/api/admin/profiles/[slug]/regenerate";

const SITE = "https://www.alt-cloud.org";
let t: TestDb;
let cloudId = 0;

const fresh: ProfileRow = {
  status: "draft",
  tagline: "Fresh tagline",
  headquarters: "Berlin, Germany",
  foundedYear: 2020,
  pricingModel: "usage-based",
  openSource: true,
  logo: null,
  regions: ["EU"],
  services: ["Compute"],
  socials: { website: "https://turbo.example/" },
  bodyMd: "## New body\n",
  updates: [{ date: "2026-12-01", kind: "launch", title: "New", body: "Launched." }],
};

beforeEach(async () => {
  vi.stubEnv("SESSION_SECRET", "s".repeat(40));
  vi.stubEnv("ADMIN_EMAIL_DOMAINS", "datum.net");
  vi.stubEnv("ADMIN_AUTH_MODE", "");
  vi.stubEnv("DATA_ENV", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  t = await createTestDb();
  vi.stubEnv("TURSO_DATABASE_URL", t.url);
  resetDb();
  clearCache();
  buildMock.mockReset();
  buildMock.mockResolvedValue(fresh);
  const r = await t.client.execute(
    "INSERT INTO clouds (slug, name, url, description, score, category, date_added) VALUES ('turbo','Turbo','https://turbo.example/','Runs things.',3,'Workload Clouds','2026-01-01') RETURNING id"
  );
  cloudId = Number(r.rows[0].id);
  await t.client.execute({
    sql: "INSERT INTO profiles (cloud_id, status, tagline, socials, body_md, updated_at) VALUES (?, 'reviewed', 'Old', '{\"github\":\"https://github.com/x\"}', 'old body', '2026-01-01T00:00:00Z')",
    args: [cloudId],
  });
  await t.client.execute({
    sql: "INSERT INTO profile_updates (cloud_id, date, kind, title, body) VALUES (?, '2025-01-01', 'news', 'Old update', 'x')",
    args: [cloudId],
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetDb();
  clearCache();
});

const cookie = () =>
  `admin_session=${signSession({ sub: "jc:octo@datum.net", email: "octo@datum.net", exp: Math.floor(Date.now() / 1000) + 600 })}`;
function call(slug: string, opts: { login?: boolean; origin?: string } = {}) {
  const headers: Record<string, string> = { origin: opts.origin ?? SITE };
  if (opts.login !== false) headers.cookie = cookie();
  const request = new Request(`${SITE}/api/admin/profiles/${slug}/regenerate`, {
    method: "POST",
    headers,
  });
  return POST({ request, params: { slug } } as unknown as Parameters<typeof POST>[0]);
}
const row = async (sql: string) => (await t.client.execute({ sql, args: [cloudId] })).rows;

describe("POST /api/admin/profiles/[slug]/regenerate", () => {
  it("replaces the profile and its updates, back to draft, with an audit row holding the old one", async () => {
    expect((await getProfile("turbo"))?.data.tagline).toBe("Old"); // prime the cache
    const res = await call("turbo");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(buildMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Turbo", url: "https://turbo.example/", score: 3 })
    );
    const [p] = await row("SELECT * FROM profiles WHERE cloud_id = ?");
    expect(p.status).toBe("draft");
    expect(p.tagline).toBe("Fresh tagline");
    expect(p.headquarters).toBe("Berlin, Germany");
    expect(p.open_source).toBe(1);
    expect(JSON.parse(String(p.socials))).toEqual({ website: "https://turbo.example/" });
    expect(p.body_md).toBe("## New body\n");
    expect(p.updated_at).not.toBe("2026-01-01T00:00:00Z");
    const updates = await row("SELECT title FROM profile_updates WHERE cloud_id = ?");
    expect(updates.map((u) => u.title)).toEqual(["New"]);
    const [audit] = await row("SELECT * FROM audit_log WHERE target_id = ?");
    expect(audit.action).toBe("profile.regenerate");
    expect(audit.actor).toBe("octo@datum.net");
    const prev = JSON.parse(String(audit.payload)).previous;
    expect(prev.tagline).toBe("Old");
    expect(prev.status).toBe("reviewed");
    expect(prev.updates[0].title).toBe("Old update");
    expect((await getProfile("turbo"))?.data.tagline).toBe("Fresh tagline"); // cache invalidated
  });

  it("writes nothing when the profile changed while generating (409)", async () => {
    buildMock.mockImplementation(async () => {
      await t.client.execute({
        sql: "UPDATE profiles SET status = 'draft', updated_at = '2026-06-01T00:00:00Z' WHERE cloud_id = ?",
        args: [cloudId],
      });
      return fresh;
    });
    const res = await call("turbo");
    expect(res.status).toBe(409);
    const [p] = await row("SELECT tagline FROM profiles WHERE cloud_id = ?");
    expect(p.tagline).toBe("Old");
    expect(await row("SELECT title FROM profile_updates WHERE cloud_id = ?")).toHaveLength(1);
    expect(await row("SELECT * FROM audit_log WHERE target_id = ?")).toHaveLength(0);
  });

  it("a cloud without a profile (any score) gets its first draft profile and updates", async () => {
    const r = await t.client.execute(
      "INSERT INTO clouds (slug, name, url, description, score, category) VALUES ('bare','Bare','https://bare.example/','Rents servers.',2,'Infrastructure Clouds') RETURNING id"
    );
    const bareId = Number(r.rows[0].id);
    const res = await call("bare");
    expect(res.status).toBe(200);
    expect(buildMock).toHaveBeenCalledWith(expect.objectContaining({ name: "Bare", score: 2 }));
    const p = (
      await t.client.execute({ sql: "SELECT * FROM profiles WHERE cloud_id = ?", args: [bareId] })
    ).rows;
    expect(p).toHaveLength(1);
    expect(p[0].status).toBe("draft");
    expect(p[0].tagline).toBe("Fresh tagline");
    const updates = await t.client.execute({
      sql: "SELECT title FROM profile_updates WHERE cloud_id = ?",
      args: [bareId],
    });
    expect(updates.rows.map((u) => u.title)).toEqual(["New"]);
    const [audit] = (
      await t.client.execute({ sql: "SELECT * FROM audit_log WHERE target_id = ?", args: [bareId] })
    ).rows;
    expect(audit.action).toBe("profile.regenerate");
    expect(JSON.parse(String(audit.payload)).previous).toBeNull();
    expect((await getProfile("bare"))?.data.tagline).toBe("Fresh tagline");
  });

  it("a first profile created meanwhile wins: 409, the generated one is not written", async () => {
    const r = await t.client.execute(
      "INSERT INTO clouds (slug, name, url, description, score, category) VALUES ('bare','Bare','https://bare.example/','Rents servers.',2,'Infrastructure Clouds') RETURNING id"
    );
    const bareId = Number(r.rows[0].id);
    buildMock.mockImplementation(async () => {
      await t.client.execute({
        sql: "INSERT INTO profiles (cloud_id, status, tagline) VALUES (?, 'draft', 'Manual')",
        args: [bareId],
      });
      return fresh;
    });
    expect((await call("bare")).status).toBe(409);
    const p = (
      await t.client.execute({
        sql: "SELECT tagline FROM profiles WHERE cloud_id = ?",
        args: [bareId],
      })
    ).rows;
    expect(p[0].tagline).toBe("Manual");
    const updates = await t.client.execute({
      sql: "SELECT * FROM profile_updates WHERE cloud_id = ?",
      args: [bareId],
    });
    expect(updates.rows).toHaveLength(0);
  });

  it("502 and no write when generation fails", async () => {
    buildMock.mockResolvedValue(null);
    expect((await call("turbo")).status).toBe(502);
    expect((await row("SELECT tagline FROM profiles WHERE cloud_id = ?"))[0].tagline).toBe("Old");
    expect(await row("SELECT * FROM audit_log WHERE target_id = ?")).toHaveLength(0);
  });

  it("503 without an Anthropic key, 404 for an unknown or malformed slug", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect((await call("turbo")).status).toBe(503);
    vi.stubEnv("ANTHROPIC_API_KEY", "k");
    expect((await call("nope")).status).toBe(404);
    expect((await call("Bad_Slug")).status).toBe(404);
    expect(buildMock).not.toHaveBeenCalled();
  });

  it("401 without a session, 403 cross-origin", async () => {
    expect((await call("turbo", { login: false })).status).toBe(401);
    expect((await call("turbo", { origin: "https://evil.example" })).status).toBe(403);
    expect(buildMock).not.toHaveBeenCalled();
  });
});
