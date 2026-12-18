import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { listProfiles } from "./profiles";
import { listSubmissions } from "./queries";
import { idFromQuery, likePattern, parseQuery } from "./search";

describe("search helpers", () => {
  it("parseQuery trims, caps and treats blank as no filter", () => {
    expect(parseQuery(null)).toBeNull();
    expect(parseQuery("   ")).toBeNull();
    expect(parseQuery("  turbo ")).toBe("turbo");
    expect(parseQuery("x".repeat(500))).toHaveLength(100);
  });

  it("likePattern escapes the LIKE wildcards and the escape character", () => {
    expect(likePattern("a%b_c\\d")).toBe("%a\\%b\\_c\\\\d%");
  });

  it("idFromQuery accepts 123 and #123 only", () => {
    expect(idFromQuery("123")).toBe(123);
    expect(idFromQuery("#7")).toBe(7);
    expect(idFromQuery("0")).toBeNull();
    expect(idFromQuery("12a")).toBeNull();
    expect(idFromQuery("turbo")).toBeNull();
  });
});

describe("admin list search", () => {
  let t: TestDb;
  const saved = process.env.TURSO_DATABASE_URL;

  beforeEach(async () => {
    t = await createTestDb();
    process.env.TURSO_DATABASE_URL = t.url;
    resetDb();
    const add = async (slug: string, name: string, score = 3, hidden = 0) =>
      Number(
        (
          await t.client.execute({
            sql: "INSERT INTO clouds (slug, name, url, description, score, category, hidden) VALUES (?, ?, ?, 'd', ?, 'Service Clouds', ?) RETURNING id",
            args: [slug, name, `https://${slug}.example/`, score, hidden],
          })
        ).rows[0].id
      );
    const turbo = await add("turbo", "Turbo Cloud");
    const percent = await add("hundred-percent", "100% Uptime", 2);
    await add("bare", "Bare Metal Co", 2, 1);
    await t.client.execute({
      sql: "INSERT INTO profiles (cloud_id, status) VALUES (?, 'draft'), (?, 'reviewed')",
      args: [turbo, percent],
    });
    for (const [url, name, cloud] of [
      ["https://turbo.example/", "Turbo Cloud", turbo],
      ["https://other.example/", "Other", null],
      ["https://percent.example/", "100% Uptime", percent],
    ] as const) {
      await t.client.execute({
        sql: "INSERT INTO submissions (url, name, score, status, cloud_id, evaluated_at) VALUES (?, ?, 3, ?, ?, '2026-12-01T00:00:00Z')",
        args: [url, name, cloud ? "approved" : "evaluated", cloud],
      });
    }
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.TURSO_DATABASE_URL;
    else process.env.TURSO_DATABASE_URL = saved;
    resetDb();
  });

  it("submissions: by name, URL and #id, combined with status, with the cloud slug", async () => {
    expect((await listSubmissions(null, 1, "turbo")).items.map((i) => i.id)).toEqual([1]);
    expect((await listSubmissions(null, 1, "other.example")).items.map((i) => i.id)).toEqual([2]);
    expect((await listSubmissions(null, 1, "#3")).items.map((i) => i.id)).toEqual([3]);
    expect((await listSubmissions("evaluated", 1, "turbo")).items).toEqual([]);
    const [turbo] = (await listSubmissions("approved", 1, "TURBO")).items;
    expect(turbo.cloudSlug).toBe("turbo");
    expect((await listSubmissions(null, 1, null)).items).toHaveLength(3);
  });

  it("submissions: % is matched literally, not as a wildcard", async () => {
    expect((await listSubmissions(null, 1, "%")).items.map((i) => i.id)).toEqual([3]);
    expect((await listSubmissions(null, 1, "_")).items).toEqual([]);
  });

  it("profiles: tabs by status plus clouds without a profile, searchable by name or slug", async () => {
    expect((await listProfiles("draft", 1)).items.map((i) => i.slug)).toEqual(["turbo"]);
    expect((await listProfiles("reviewed", 1, "percent")).items.map((i) => i.slug)).toEqual([
      "hundred-percent",
    ]);
    expect((await listProfiles("reviewed", 1, "turbo")).items).toEqual([]);
    const [bare] = (await listProfiles("missing", 1)).items;
    expect(bare).toMatchObject({
      slug: "bare",
      status: null,
      updatedAt: null,
      score: 2,
      hidden: true,
    });
    expect((await listProfiles("missing", 1, "metal")).items).toHaveLength(1);
    expect((await listProfiles("missing", 1, "turbo")).items).toEqual([]);
  });
});
