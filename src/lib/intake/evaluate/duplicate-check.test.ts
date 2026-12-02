import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../../db";
import { createTestDb, type TestDb } from "../../data/test-db";
import { findDuplicate, findFuzzyName, findWatchlistMatch } from "./duplicate-check";

const cloud = (name: string, url: string) => ({ name, url });
const lookup = async () => ["8.8.8.8"];

describe("findFuzzyName (port of check_clouds_json)", () => {
  it("matches the same domain, ignoring www, path and case", () => {
    const m = findFuzzyName("acme.example", "", [
      cloud("Acme", "https://WWW.Acme.example/pricing"),
    ]);
    expect(m?.kind).toBe("exact_domain");
    expect(m?.entry.name).toBe("Acme");
  });
  it("matches a name that is the same after dropping noise words", () => {
    expect(
      findFuzzyName("x.example", "ACME Cloud", [cloud("Acme", "https://acme.dev/")])?.kind
    ).toBe("fuzzy_name");
  });
  it("does not treat Namecheap as a duplicate of Heap (token sets, not substrings)", () => {
    expect(findFuzzyName("x.example", "Namecheap", [cloud("Heap", "https://heap.io/")])).toBeNull();
  });
  it("matches a short brand name that is identical after normalising", () => {
    expect(findFuzzyName("x.example", "Ory", [cloud("Ory", "https://ory.sh/")])?.kind).toBe(
      "fuzzy_name"
    );
  });
  it("matches when a token of at least four characters is shared", () => {
    const m = findFuzzyName("x.example", "Fast GPUs Hosting", [
      cloud("GPUs Direct", "https://g.dev/"),
    ]);
    expect(m?.kind).toBe("fuzzy_name");
  });
  it("prefers an exact domain over an earlier fuzzy name hit", () => {
    const m = findFuzzyName("other.example", "Acme Labs", [
      cloud("Acme", "https://acme.dev/"),
      cloud("Other", "https://other.example/"),
    ]);
    expect(m?.kind).toBe("exact_domain");
    expect(m?.entry.name).toBe("Other");
  });
  it("skips the name check when the submitted name is empty", () => {
    expect(findFuzzyName("x.example", "", [cloud("Acme", "https://acme.dev/")])).toBeNull();
  });
});

describe("findDuplicate (port of check_clouds_json_with_redirects)", () => {
  const listed = [cloud("New Co", "https://new.example/"), cloud("Zed", "https://zed.dev/")];
  const redirectTo = (to: string) =>
    vi.fn<typeof fetch>(async (input) =>
      String(input).startsWith("https://old.example")
        ? new Response(null, { status: 301, headers: { Location: to } })
        : new Response("ok")
    );

  it("returns the exact domain match without any network call", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const m = await findDuplicate("https://new.example/x", "", listed, { fetchImpl, lookup });
    expect(m?.kind).toBe("exact_domain");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("catches a URL that redirects to a listed domain", async () => {
    const fetchImpl = redirectTo("https://new.example/home");
    const m = await findDuplicate("https://old.example/", "", listed, { fetchImpl, lookup });
    expect(m?.kind).toBe("redirect_domain");
    expect(m?.entry.name).toBe("New Co");
  });
  it("returns null when the redirect lands on an unlisted domain", async () => {
    const fetchImpl = redirectTo("https://elsewhere.example/");
    expect(
      await findDuplicate("https://old.example/", "", listed, { fetchImpl, lookup })
    ).toBeNull();
  });
  it("returns null when the live check fails (fail-open)", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError("network down");
    });
    expect(
      await findDuplicate("https://old.example/", "", listed, { fetchImpl, lookup })
    ).toBeNull();
  });
  it("upgrades a fuzzy name hit to redirect_domain when both resolve to the same domain", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const u = String(input);
      if (u.startsWith("https://old.example"))
        return new Response(null, { status: 301, headers: { Location: "https://same.example/" } });
      if (u.startsWith("https://acme.dev"))
        return new Response(null, { status: 301, headers: { Location: "https://same.example/" } });
      return new Response("ok");
    });
    const m = await findDuplicate(
      "https://old.example/",
      "Acme",
      [cloud("Acme", "https://acme.dev/")],
      {
        fetchImpl,
        lookup,
      }
    );
    expect(m?.kind).toBe("redirect_domain");
  });
  it("keeps a fuzzy name hit when the redirects differ", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("ok"));
    const m = await findDuplicate(
      "https://old.example/",
      "Acme",
      [cloud("Acme", "https://acme.dev/")],
      {
        fetchImpl,
        lookup,
      }
    );
    expect(m?.kind).toBe("fuzzy_name");
  });
});

describe("findWatchlistMatch", () => {
  let t: TestDb;
  const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV"] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(async () => {
    for (const k of KEYS) saved[k] = process.env[k];
    t = await createTestDb();
    process.env.TURSO_DATABASE_URL = t.url;
    delete process.env.DATA_ENV;
    resetDb();
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetDb();
  });

  it("finds the watchlist row with the same domain", async () => {
    await t.client.execute({
      sql: "INSERT INTO watchlist (name, url, category, date_added, reason_not_qualifying, criteria_need, last_reviewed) VALUES (?,?,?,?,?,?,?)",
      args: [
        "Wl Co",
        "https://www.wl.example/",
        "Service Clouds",
        "2026-01-01",
        "r",
        "pricing, sla",
        "2026-01-02",
      ],
    });
    const m = await findWatchlistMatch("https://wl.example/pricing");
    expect(m?.name).toBe("Wl Co");
    expect(m?.criteriaNeed).toBe("pricing, sla");
    expect(await findWatchlistMatch("https://other.example/")).toBeNull();
  });
});
