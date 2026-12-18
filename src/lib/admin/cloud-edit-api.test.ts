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

import { POST } from "../../pages/api/admin/profiles/[slug]/edit";

const SITE = "https://www.alt-cloud.org";
const TS = "2026-01-01T00:00:00Z";
let t: TestDb;
let turboId = 0;
let bareId = 0;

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
  turboId = Number(
    (
      await t.client.execute({
        sql: "INSERT INTO clouds (slug, name, url, description, score, category, date_added, updated_at) VALUES ('turbo','Turbo','https://turbo.example/','Runs things.',3,'Workload Clouds','2026-01-01',?) RETURNING id",
        args: [TS],
      })
    ).rows[0].id
  );
  await t.client.execute({
    sql: "INSERT INTO cloud_tags (cloud_id, tag, position) VALUES (?, 'llm-inference', 0), (?, 'gpu', 1)",
    args: [turboId, turboId],
  });
  await t.client.execute({
    sql: "INSERT INTO profiles (cloud_id, status, tagline, regions, socials, body_md, updated_at) VALUES (?, 'reviewed', 'Old', '[\"EU\"]', '{\"github\":\"https://github.com/turbo\"}', 'old body', ?)",
    args: [turboId, TS],
  });
  bareId = Number(
    (
      await t.client.execute({
        sql: "INSERT INTO clouds (slug, name, url, description, score, category, date_added, updated_at) VALUES ('bare','Bare','https://bare.example/','Rents servers.',2,'Infrastructure Clouds','2026-01-01',?) RETURNING id",
        args: [TS],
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

/** The form as rendered for turbo, unchanged. */
const turboForm = (over: Record<string, unknown> = {}) => ({
  cloudUpdatedAt: TS,
  profileUpdatedAt: TS,
  name: "Turbo",
  description: "Runs things.",
  category: "Workload Clouds",
  tags: ["llm-inference", "gpu"],
  tagline: "Old",
  headquarters: "",
  foundedYear: null,
  pricingModel: null,
  openSource: null,
  logo: "",
  regions: ["EU"],
  services: [],
  socials: { github: "https://github.com/turbo", website: "", x: "", linkedin: "" },
  bodyMd: "old body\n",
  ...over,
});

function call(
  slug: string,
  body: unknown,
  opts: { login?: boolean; origin?: string; raw?: string } = {}
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin: opts.origin ?? SITE,
  };
  if (opts.login !== false) headers.cookie = cookie();
  const request = new Request(`${SITE}/api/admin/profiles/${slug}/edit`, {
    method: "POST",
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
  return POST({ request, params: { slug } } as unknown as Parameters<typeof POST>[0]);
}
const q = async (sql: string, args: (string | number)[] = []) =>
  (await t.client.execute({ sql, args })).rows;

describe("POST /api/admin/profiles/[slug]/edit", () => {
  it("an unchanged form is a no-op: no write, no audit, no dispatch", async () => {
    const res = await call("turbo", turboForm());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, changed: false });
    expect(await q("SELECT * FROM audit_log")).toHaveLength(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("profile-only edit: updates the profile, keeps its status, audits, does not dispatch", async () => {
    expect((await getProfile("turbo"))?.data.tagline).toBe("Old"); // prime the cache
    const res = await call(
      "turbo",
      turboForm({
        tagline: "New tagline",
        headquarters: "Berlin, Germany",
        foundedYear: "2019",
        pricingModel: "usage-based",
        openSource: true,
        regions: ["EU", "US"],
        services: ["GPUs", "GPUs", " Inference "],
        socials: { github: "https://github.com/turbo", website: "https://turbo.example/" },
        bodyMd: "## About\r\n\r\nNew body.\r\n\r\n",
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, changed: true });
    const [p] = await q("SELECT * FROM profiles WHERE cloud_id = ?", [turboId]);
    expect(p.status).toBe("reviewed");
    expect(p.tagline).toBe("New tagline");
    expect(p.founded_year).toBe(2019);
    expect(p.open_source).toBe(1);
    expect(JSON.parse(String(p.services))).toEqual(["GPUs", "Inference"]);
    expect(JSON.parse(String(p.socials))).toEqual({
      github: "https://github.com/turbo",
      website: "https://turbo.example/",
    });
    expect(p.body_md).toBe("## About\n\nNew body.");
    expect(p.updated_at).not.toBe(TS);
    const [c] = await q("SELECT updated_at FROM clouds WHERE id = ?", [turboId]);
    expect(c.updated_at).toBe(TS);
    const [a] = await q("SELECT * FROM audit_log");
    expect([a.actor, a.action, a.target_type, Number(a.target_id)]).toEqual([
      "octo@datum.net",
      "cloud.edit",
      "cloud",
      turboId,
    ]);
    const payload = JSON.parse(String(a.payload));
    expect(payload.previous.tagline).toBe("Old");
    expect(payload.next.tagline).toBe("New tagline");
    expect(payload.previous).not.toHaveProperty("name");
    expect(dispatchMock).not.toHaveBeenCalled();
    expect((await getProfile("turbo"))?.data.tagline).toBe("New tagline"); // cache dropped
  });

  it("README fields: renames (slug kept), recategorises, retags and dispatches data-changed", async () => {
    const res = await call(
      "turbo",
      turboForm({
        name: "Turbo Compute",
        description: "Rents fast GPUs.",
        category: "Infrastructure Clouds",
        tags: ["gpu", "owns-hardware", "region:de"],
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, changed: true, dispatched: true });
    const [c] = await q("SELECT * FROM clouds WHERE id = ?", [turboId]);
    expect([c.slug, c.name, c.description, c.category]).toEqual([
      "turbo",
      "Turbo Compute",
      "Rents fast GPUs.",
      "Infrastructure Clouds",
    ]);
    expect(c.updated_at).not.toBe(TS);
    const tags = await q("SELECT tag FROM cloud_tags WHERE cloud_id = ? ORDER BY position", [
      turboId,
    ]);
    expect(tags.map((r) => r.tag)).toEqual(["gpu", "owns-hardware", "region:de"]);
    const [p] = await q("SELECT updated_at FROM profiles WHERE cloud_id = ?", [turboId]);
    expect(p.updated_at).toBe(TS); // profile untouched
    expect(dispatchMock).toHaveBeenCalledWith("data-changed", {});
  });

  it("a cloud without a profile: saving profile fields creates a draft profile", async () => {
    const res = await call("bare", {
      cloudUpdatedAt: TS,
      profileUpdatedAt: null,
      name: "Bare",
      description: "Rents servers.",
      category: "Infrastructure Clouds",
      tags: [],
      tagline: "Servers by the hour",
      bodyMd: "",
    });
    expect(res.status).toBe(200);
    const [p] = await q("SELECT * FROM profiles WHERE cloud_id = ?", [bareId]);
    expect(p.status).toBe("draft");
    expect(p.tagline).toBe("Servers by the hour");
    const payload = JSON.parse(String((await q("SELECT payload FROM audit_log"))[0].payload));
    expect(payload.profileCreated).toBe(true);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("a cloud without a profile: a README-only edit does not create an empty profile", async () => {
    const res = await call("bare", {
      cloudUpdatedAt: TS,
      profileUpdatedAt: null,
      name: "Bare Metal",
      description: "Rents servers.",
      category: "Infrastructure Clouds",
      tags: [],
    });
    expect(res.status).toBe(200);
    expect(await q("SELECT * FROM profiles WHERE cloud_id = ?", [bareId])).toHaveLength(0);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it("validation errors name the field and write nothing", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ name: "" }, "name"],
      [{ name: "Turbo [beta]" }, "name"],
      [{ description: "x".repeat(301) }, "description"],
      [{ description: "line\nbreak" }, "description"],
      [{ category: "Cloudy Clouds" }, "category"],
      [{ tags: ["not-a-tag"] }, "tags"],
      [{ tags: ["unverified"] }, "tags"],
      [{ category: "Service Clouds", tags: ["llm-inference"] }, "tags"],
      [{ tags: ["llm-inference", "batch-gpu", "vector", "agent-sandbox", "ci-builds"] }, "tags"],
      [{ foundedYear: "19x9" }, "foundedYear"],
      [{ foundedYear: 1500 }, "foundedYear"],
      [{ pricingModel: "free" }, "pricingModel"],
      [{ openSource: "yes" }, "openSource"],
      [{ logo: "javascript:alert(1)" }, "logo"],
      [{ socials: { x: "ftp://x.example/" } }, "socials.x"],
      [{ regions: "EU" }, "regions"],
      [{ services: ["x".repeat(101)] }, "services"],
      [{ bodyMd: "x".repeat(20_001) }, "bodyMd"],
      [{ tagline: "x".repeat(201) }, "tagline"],
    ];
    for (const [over, field] of cases) {
      const res = await call("turbo", turboForm(over));
      expect(res.status, JSON.stringify(over).slice(0, 80)).toBe(400);
      expect((await res.json()).field).toBe(field);
    }
    expect(await q("SELECT * FROM audit_log")).toHaveLength(0);
    expect((await q("SELECT name FROM clouds WHERE id = ?", [turboId]))[0].name).toBe("Turbo");
  });

  it("409 and no write when the cloud or the profile changed since the form was rendered", async () => {
    expect(
      (await call("turbo", turboForm({ cloudUpdatedAt: "2025-01-01T00:00:00Z", tagline: "X" })))
        .status
    ).toBe(409);
    expect(
      (await call("turbo", turboForm({ profileUpdatedAt: "2025-01-01T00:00:00Z", tagline: "X" })))
        .status
    ).toBe(409);
    expect((await call("turbo", turboForm({ profileUpdatedAt: null, tagline: "X" }))).status).toBe(
      409
    );
    expect(await q("SELECT * FROM audit_log")).toHaveLength(0);
    expect((await q("SELECT tagline FROM profiles WHERE cloud_id = ?", [turboId]))[0].tagline).toBe(
      "Old"
    );
  });

  it("404 for unknown or malformed slugs, 400 bad JSON, 413 oversized, 401/403 auth", async () => {
    expect((await call("nope", turboForm())).status).toBe(404);
    expect((await call("Bad_Slug", turboForm())).status).toBe(404);
    expect((await call("turbo", null, { raw: "{" })).status).toBe(400);
    expect((await call("turbo", null, { raw: "[]" })).status).toBe(400);
    expect(
      (await call("turbo", null, { raw: JSON.stringify({ bodyMd: "x".repeat(70_000) }) })).status
    ).toBe(413);
    expect((await call("turbo", turboForm({ tagline: "X" }), { login: false })).status).toBe(401);
    expect(
      (await call("turbo", turboForm({ tagline: "X" }), { origin: "https://evil.example" })).status
    ).toBe(403);
    expect(await q("SELECT * FROM audit_log")).toHaveLength(0);
  });
});
