import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { findListedDuplicate, normalizeDomain, normalizeName } from "./duplicates";
import { createBatch } from "./repo";

const fixture = JSON.parse(
  readFileSync(join(process.cwd(), "tests/fixtures/intake/domains.json"), "utf8")
) as { domains: [string, string][]; names: [string, string][] };

describe("normalizeDomain / normalizeName parity with scripts/check_duplicates.py", () => {
  it.each(fixture.domains)("domain %j -> %j", (raw, expected) => {
    expect(normalizeDomain(raw)).toBe(expected);
  });
  it.each(fixture.names)("name %j -> %j", (raw, expected) => {
    expect(normalizeName(raw)).toBe(expected);
  });
});

describe("findListedDuplicate", () => {
  let t: TestDb;
  const saved = process.env.TURSO_DATABASE_URL;
  beforeEach(async () => {
    t = await createTestDb();
    process.env.TURSO_DATABASE_URL = t.url;
    resetDb();
    await t.client.execute({
      sql: "INSERT INTO clouds (slug, name, url, description, score, unverified, category, date_added) VALUES ('fly-io','Fly.io','https://fly.io/','Run apps.',3,0,'Workload Cloud','2024-01-01')",
      args: [],
    });
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.TURSO_DATABASE_URL;
    else process.env.TURSO_DATABASE_URL = saved;
    resetDb();
  });

  it("matches a listed cloud by domain", async () => {
    const d = await findListedDuplicate("https://www.fly.io/docs");
    expect(d?.slug).toBe("fly-io");
  });
  it("matches a non-terminal submission by domain, ignores terminal ones", async () => {
    const { submissionIds } = await createBatch({
      urls: ["https://pending.example.com/secret/path?token=abc"],
      notes: null,
      source: "form",
      ipHash: null,
    });
    const dup = await findListedDuplicate("https://www.pending.example.com/x");
    expect(dup).toBeDefined();
    expect(dup?.url).toBe("pending.example.com"); // never the stored path/query
    await t.client.execute({
      sql: "UPDATE submissions SET status='rejected' WHERE id = ?",
      args: [submissionIds[0]],
    });
    expect(await findListedDuplicate("https://pending.example.com/")).toBeUndefined();
  });
  it("returns undefined for unknown domains", async () => {
    expect(await findListedDuplicate("https://nothing.example.org")).toBeUndefined();
  });
});
