import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withSlugs } from "../clouds";
import { assertDbMatchesEnv, getDb, resetDb } from "../db";
import { clearCache } from "./cache";
import { getCloudBySlug, getClouds, loadClouds } from "./clouds";
import { getProfile } from "./profiles";
import { createTestDb, type TestDb } from "./test-db";
import { getWatchlist } from "./watchlist";

const ENV_KEYS = ["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN", "DATA_ENV", "TURSO_ORG"] as const;

describe("assertDbMatchesEnv / getDb refuses env/db mismatch", () => {
  const cases: [string | undefined, string, boolean][] = [
    ["production", "libsql://alt-clouds-pv-x-datum.turso.io", false],
    ["preview", "libsql://alt-cloud-datum.turso.io", false],
    ["production", "file:x.db", false],
    ["preview", "libsql://alt-clouds-pv-x-datum.turso.io", true],
    ["production", "libsql://alt-cloud-datum.turso.io", true],
    ["production", "libsql://alt-clouds-datum.turso.io", false], // the old name
    ["production", "libsql://alt-cloud-other.turso.io", false],
    ["production", "http://alt-cloud-datum.turso.io", false],
    ["production", "ws://alt-cloud-datum.turso.io", false],
    ["production", "https://alt-cloud-datum.turso.io", true],
    ["production", "LIBSQL://ALT-CLOUD-DATUM.TURSO.IO", true],
    ["production", "libsql://alt-cloud-datum.evil.example", false],
    ["preview", "libsql://alt-clouds-pv-x-datum.turso.io.evil.example", false],
    ["preview", "http://alt-clouds-pv-x-datum.turso.io", false],
    ["preview", "https://alt-clouds-pv-x-datum.turso.io", true],
    ["preview", "file:x.db", false],
    ["bogus", "file:x.db", false],
    ["local", "file:x.db", true],
    ["", "file:x.db", true],
    [undefined, "x.db", true],
  ];

  it.each(cases)("DATA_ENV=%s url=%s ok=%s", (dataEnv, url, ok) => {
    if (ok) expect(() => assertDbMatchesEnv(url, dataEnv, "datum")).not.toThrow();
    else expect(() => assertDbMatchesEnv(url, dataEnv, "datum")).toThrow();
  });

  it("org is case-insensitive", () => {
    expect(() =>
      assertDbMatchesEnv("libsql://alt-cloud-datum.turso.io", "production", "Datum")
    ).not.toThrow();
  });

  it("production requires an org", () => {
    expect(() =>
      assertDbMatchesEnv("libsql://alt-cloud-datum.turso.io", "production", undefined)
    ).toThrow();
  });

  describe("getDb", () => {
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
      for (const k of ENV_KEYS) saved[k] = process.env[k];
      resetDb();
    });
    afterEach(() => {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      resetDb();
    });

    it("throws when TURSO_DATABASE_URL is unset", async () => {
      delete process.env.TURSO_DATABASE_URL;
      await expect(getDb()).rejects.toThrow(/TURSO_DATABASE_URL/);
    });

    it("refuses a mismatched database before connecting", async () => {
      process.env.TURSO_DATABASE_URL = "libsql://alt-clouds-pv-x-datum.turso.io";
      process.env.DATA_ENV = "production";
      process.env.TURSO_ORG = "datum";
      await expect(getDb()).rejects.toThrow(/DATA_ENV=production/);
    });

    it("is a singleton for a file: database", async () => {
      process.env.TURSO_DATABASE_URL = "file::memory:";
      process.env.DATA_ENV = "local";
      const a = await getDb();
      const b = await getDb();
      expect(a).toBe(b);
    });
  });
});

describe("getClouds", () => {
  let db: TestDb;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    db = await createTestDb();
    process.env.TURSO_DATABASE_URL = db.url;
    process.env.DATA_ENV = "local";
    resetDb();
    clearCache();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetDb();
    clearCache();
    db.client.close();
  });

  async function seed() {
    const insert = `INSERT INTO clouds (id, slug, name, url, description, score, unverified, category, date_added)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    await db.client.batch(
      [
        {
          sql: insert,
          args: [
            1,
            "zeta-cloud",
            "Zeta Cloud",
            "https://zeta.example",
            "Runs zeta.",
            3,
            0,
            "Workload Clouds",
            "2026-01-02",
          ],
        },
        {
          sql: insert,
          args: [
            2,
            "alpha-host",
            "alpha Host",
            "https://alpha.example",
            "Hosts alpha.",
            2,
            1,
            "Infrastructure Clouds",
            null,
          ],
        },
        {
          sql: insert,
          args: [
            3,
            "beta-host",
            "Beta Host",
            "https://beta.example",
            "Hosts beta.",
            3,
            0,
            "Workload Clouds",
            "2026-02-03",
          ],
        },
        {
          sql: "INSERT INTO cloud_tags (cloud_id, tag, position) VALUES (?, ?, ?)",
          args: [1, "gpu", 1],
        },
        {
          sql: "INSERT INTO cloud_tags (cloud_id, tag, position) VALUES (?, ?, ?)",
          args: [1, "open-source", 0],
        },
      ],
      "write"
    );
  }

  it("getClouds maps rows to Cloud shape", async () => {
    await seed();
    const clouds = await getClouds();
    // Taxonomy category order, then case-insensitive name.
    expect(clouds.map((c) => c.slug)).toEqual(["alpha-host", "beta-host", "zeta-cloud"]);

    const alpha = clouds[0];
    expect(alpha).toEqual({
      name: "alpha Host",
      url: "https://alpha.example",
      description: "Hosts alpha.",
      score: 2,
      categories: ["Infrastructure Clouds"],
      unverified: true,
      slug: "alpha-host",
    });
    expect("tags" in alpha).toBe(false);
    expect("dateAdded" in alpha).toBe(false);

    const beta = clouds[1];
    expect("unverified" in beta).toBe(false);
    expect("tags" in beta).toBe(false);
    expect(beta.dateAdded).toBe("2026-02-03");

    const zeta = clouds[2];
    expect(zeta.categories).toEqual(["Workload Clouds"]);
    expect(zeta.tags).toEqual(["open-source", "gpu"]);
    expect(zeta.unverified).toBeUndefined();
    expect(zeta.score).toBe(3);
  });

  it("getCloudBySlug finds one or returns undefined", async () => {
    await seed();
    expect((await getCloudBySlug("beta-host"))?.name).toBe("Beta Host");
    expect(await getCloudBySlug("nope")).toBeUndefined();
  });

  it("rejects a reserved slug", async () => {
    await db.client.execute({
      sql: `INSERT INTO clouds (slug, name, url, description, score, category) VALUES (?, ?, ?, ?, ?, ?)`,
      args: ["blog", "Blog", "https://b.example", "x", 3, "Workload Clouds"],
    });
    await expect(loadClouds(db.client)).rejects.toThrow(/reserved/);
  });

  it("uses the DB slug, so a renamed cloud keeps its slug and profile", async () => {
    // Python's update_cloud keeps the old slug on a rename; profiles join on clouds.slug.
    await db.client.batch(
      [
        {
          sql: `INSERT INTO clouds (id, slug, name, url, description, score, category)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [7, "old-name", "Brand New Name", "https://n.example", "x", 3, "Workload Clouds"],
        },
        {
          sql: `INSERT INTO profiles (cloud_id, status, regions, services, socials, body_md)
                VALUES (?, 'reviewed', '[]', '[]', '{}', '')`,
          args: [7],
        },
      ],
      "write"
    );
    const clouds = await getClouds();
    expect(clouds.map((c) => c.slug)).toEqual(["old-name"]);
    expect((await getCloudBySlug("old-name"))?.name).toBe("Brand New Name");
    expect(await getCloudBySlug("brand-new-name")).toBeUndefined();
    expect((await getProfile("old-name"))?.id).toBe("old-name");
  });

  it("getWatchlist maps rows in id order", async () => {
    await db.client.execute({
      sql: `INSERT INTO watchlist (name, url, category, date_added, reason_not_qualifying, criteria_need, last_reviewed)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "W",
        "https://w.example",
        "Workload Clouds",
        "2026-03-01",
        "no pricing",
        "pricing",
        "2026-04-01",
      ],
    });
    expect(await getWatchlist()).toEqual([
      {
        id: 1,
        name: "W",
        url: "https://w.example",
        category: "Workload Clouds",
        dateAdded: "2026-03-01",
        reasonNotQualifying: "no pricing",
        criteriaNeed: "pricing",
        lastReviewed: "2026-04-01",
      },
    ]);
  });
});

describe("withSlugs", () => {
  const base = { url: "u", description: "d", score: 3 as const, categories: ["Workload Clouds"] };
  it("prefers a given slug and validates it", () => {
    expect(withSlugs([{ ...base, name: "New", slug: "old" }])[0].slug).toBe("old");
    expect(() => withSlugs([{ ...base, name: "X", slug: "healthz" }])).toThrow(/reserved/);
    expect(() => withSlugs([{ ...base, name: "X", slug: "" }])).toThrow(/empty/);
    expect(() =>
      withSlugs([
        { ...base, name: "A", slug: "same" },
        { ...base, name: "B", slug: "same" },
      ])
    ).toThrow(/collision/);
  });

  it("throws on empty slug and on collision", () => {
    expect(() => withSlugs([{ ...base, name: "!!!" }])).toThrow(/empty/);
    expect(() =>
      withSlugs([
        { ...base, name: "A B" },
        { ...base, name: "a-b" },
      ])
    ).toThrow(/collision/);
  });
});
