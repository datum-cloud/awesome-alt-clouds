import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../../db";
import { createTestDb, type TestDb } from "../../data/test-db";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("../dispatch", () => ({ dispatch: (...a: unknown[]) => dispatchMock(...a) }));

import { loadSubmission } from "../../admin/submissions";
import { approveSubmission } from "./approve-job";
import { insertCloudStmts, validateNewCloud, type CloudRow } from "./cloud-stmts";
import {
  buildProfile,
  profileRowFromMdx,
  upsertDraftProfileStmts,
  type ProfileRow,
} from "./profile";

let t: TestDb;
const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "INTAKE_RUNNER"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  process.env.INTAKE_RUNNER = "server";
  dispatchMock.mockClear();
  resetDb();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
});

const SUGGESTED = {
  name: "Acme Cloud",
  description: "Provides GPU servers by the hour.",
  category: "Infrastructure Clouds",
  tags: ["gpu", "region:de"],
};

async function evaluated(
  suggested: Record<string, unknown> = SUGGESTED,
  url = "https://acme.example/"
) {
  const r = await t.client.execute({
    sql: "INSERT INTO submissions (url, name, score, status, status_changed_at, evaluated_at, suggested) VALUES (?, ?, 3, 'evaluated', '2026-01-01T00:00:00Z', 'x', ?) RETURNING id",
    args: [url, String(suggested.name ?? ""), JSON.stringify(suggested)],
  });
  return Number(r.rows[0].id);
}

const PROFILE: ProfileRow = {
  status: "draft",
  tagline: "GPUs by the hour",
  headquarters: null,
  foundedYear: null,
  pricingModel: "hourly",
  openSource: null,
  logo: null,
  regions: ["Frankfurt"],
  services: ["GPU servers"],
  socials: { website: "https://acme.example/" },
  bodyMd: "## What makes Acme Cloud different\n\nFast.\n",
  updates: [],
};

const one = async (sql: string, args: (string | number)[] = []) =>
  (await t.client.execute({ sql, args })).rows;

describe("approveSubmission", () => {
  it("approves in one batch: cloud, tags, draft profile, watchlist row removed, cloud_id set", async () => {
    await t.client.execute(
      "INSERT INTO watchlist (name, url, category, date_added, reason_not_qualifying, criteria_need, last_reviewed) VALUES ('Acme', 'https://acme.example/', 'x', '2026-01-01', 'r', 'n', '2026-01-01')"
    );
    const id = await evaluated();
    const r = await approveSubmission(
      (await loadSubmission(id))!,
      "octo",
      {},
      {
        buildProfile: async () => PROFILE,
        today: "2026-12-02",
      }
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "approved", profile: "created" });

    const [cloud] = await one("SELECT * FROM clouds WHERE url = 'https://acme.example/'");
    expect(cloud).toMatchObject({
      slug: "acme-cloud",
      name: "Acme Cloud",
      score: 3,
      unverified: 0,
      category: "Infrastructure Clouds",
      date_added: "2026-12-02",
    });
    const tags = await one("SELECT tag FROM cloud_tags WHERE cloud_id = ? ORDER BY position", [
      Number(cloud.id),
    ]);
    expect(tags.map((x) => x.tag)).toEqual(["gpu", "region:de"]);
    const [profile] = await one("SELECT status, tagline FROM profiles WHERE cloud_id = ?", [
      Number(cloud.id),
    ]);
    expect(profile).toMatchObject({ status: "draft", tagline: "GPUs by the hour" });
    expect(await one("SELECT 1 FROM watchlist")).toHaveLength(0);
    const [sub] = await one("SELECT status, cloud_id, decision FROM submissions WHERE id = ?", [
      id,
    ]);
    expect(sub).toMatchObject({
      status: "approved",
      cloud_id: Number(cloud.id),
      decision: "approved",
    });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("writes nothing when the row changed meanwhile (lost compare-and-set)", async () => {
    const id = await evaluated();
    const r = await approveSubmission(
      (await loadSubmission(id))!,
      "octo",
      {},
      {
        buildProfile: async () => {
          await t.client.execute({
            sql: "UPDATE submissions SET status = 'evaluated' WHERE id = ?",
            args: [id],
          });
          return PROFILE;
        },
      }
    );
    expect(r.status).toBe(409);
    expect(await one("SELECT 1 FROM clouds")).toHaveLength(0);
    expect(await one("SELECT 1 FROM profiles")).toHaveLength(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each(["Acme [x]", "Acme <b>"])(
    "refuses the name %j and leaves the row evaluated",
    async (name) => {
      const id = await evaluated();
      const r = await approveSubmission(
        (await loadSubmission(id))!,
        "octo",
        { name },
        {
          buildProfile: async () => PROFILE,
        }
      );
      expect(r.status).toBe(400);
      expect((await one("SELECT status FROM submissions WHERE id = ?", [id]))[0].status).toBe(
        "evaluated"
      );
      expect(await one("SELECT 1 FROM clouds")).toHaveLength(0);
    }
  );

  it("a duplicate URL is refused and the row returns to evaluated with last_error", async () => {
    await t.client.execute(
      "INSERT INTO clouds (slug, name, url, description, score, unverified, category, date_added) VALUES ('other','Other','https://www.acme.example','d',2,0,'Infrastructure Clouds','2026-01-01')"
    );
    const id = await evaluated();
    const build = vi.fn(async () => PROFILE);
    const r = await approveSubmission(
      (await loadSubmission(id))!,
      "octo",
      {},
      { buildProfile: build }
    );
    expect(r.status).toBe(409);
    expect(String((r.body as { error: string }).error)).toMatch(/duplicate url/);
    const [sub] = await one("SELECT status, last_error FROM submissions WHERE id = ?", [id]);
    expect(sub.status).toBe("evaluated");
    expect(String(sub.last_error)).toMatch(/duplicate url/);
    expect(build).not.toHaveBeenCalled(); // validation runs before any model spend
    expect(await one("SELECT 1 FROM clouds")).toHaveLength(1);
  });

  it("a skipped profile (timeout) still creates the cloud and reports it", async () => {
    const id = await evaluated();
    const r = await approveSubmission(
      (await loadSubmission(id))!,
      "octo",
      {},
      {
        buildProfile: async () => null,
      }
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "approved", profile: "skipped" });
    expect(await one("SELECT 1 FROM clouds")).toHaveLength(1);
    expect(await one("SELECT 1 FROM profiles")).toHaveLength(0);
  });

  it("the admin Approve action approves inside the request in server mode", async () => {
    const { approve } = await import("../../admin/submissions");
    const key = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY; // profile generation fails fast -> skipped
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new Error("offline")))
    );
    try {
      const id = await evaluated();
      const r = await approve((await loadSubmission(id))!, "octo", {});
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ status: "approved", profile: "skipped" });
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalledWith("approve-submission", expect.anything());
    } finally {
      vi.unstubAllGlobals();
      if (key !== undefined) process.env.ANTHROPIC_API_KEY = key;
    }
  });

  it("only an evaluated row can be approved", async () => {
    const id = await evaluated();
    await t.client.execute({
      sql: "UPDATE submissions SET status = 'rejected' WHERE id = ?",
      args: [id],
    });
    const r = await approveSubmission((await loadSubmission(id))!, "octo", {});
    expect(r.status).toBe(409);
  });
});

describe("cloud statements", () => {
  const row: CloudRow = {
    name: "Beta",
    url: "https://beta.example/",
    description: "Offers things.",
    score: 2,
    category: "Infrastructure Clouds",
    unverified: false,
    tags: [],
    dateAdded: "2026-12-02",
  };
  it("refuses a reserved slug", async () => {
    await expect(validateNewCloud({ ...row, name: "Awesome" })).rejects.toThrow(/reserved/);
  });
  it("takes the slug from the domain when another provider has the name", async () => {
    const db = await import("../../db").then((m) => m.getDb());
    await db.batch(insertCloudStmts(row, "beta"), "write");
    const other = { ...row, url: "https://www.beta.ai/" };
    await expect(validateNewCloud(other)).resolves.toBe("beta-ai");
    await db.batch(insertCloudStmts(other, "beta-ai"), "write");
    await expect(validateNewCloud({ ...row, url: "https://beta.ai/gpu" })).resolves.toBe(
      "beta-ai-2"
    );
  });
  it("still refuses the same url under a taken name", async () => {
    const db = await import("../../db").then((m) => m.getDb());
    await db.batch(insertCloudStmts(row, "beta"), "write");
    await expect(validateNewCloud(row)).rejects.toThrow(/duplicate url/);
  });
});

describe("profile", () => {
  it("never overwrites an existing profile", async () => {
    const db = await import("../../db").then((m) => m.getDb());
    await t.client.execute(
      "INSERT INTO clouds (slug, name, url, description, score, unverified, category, date_added) VALUES ('c','C','https://c.example/','d',2,0,'Infrastructure Clouds','2026-01-01')"
    );
    await db.batch(
      upsertDraftProfileStmts({ ...PROFILE, tagline: "first" }, "https://c.example/"),
      "write"
    );
    await db.batch(
      upsertDraftProfileStmts(
        {
          ...PROFILE,
          tagline: "second",
          updates: [{ date: "2026-01-01", kind: "news", title: "t", body: "b" }],
        },
        "https://c.example/"
      ),
      "write"
    );
    expect((await one("SELECT tagline FROM profiles"))[0].tagline).toBe("first");
    expect(await one("SELECT 1 FROM profile_updates")).toHaveLength(0);
  });

  it("parses generated MDX into a draft row and drops an unknown pricing model", () => {
    const p = profileRowFromMdx(
      '---\nstatus: reviewed\ntagline: "Fast GPUs"\nfoundedYear: 2019\npricingModel: per-token\nregions:\n  - "EU"\n---\n\n## Body\n\nText.\n'
    );
    expect(p).toMatchObject({
      status: "draft",
      tagline: "Fast GPUs",
      foundedYear: 2019,
      pricingModel: null,
      regions: ["EU"],
      bodyMd: "## Body\n\nText.\n",
    });
  });

  it("buildProfile takes its budget from INTAKE_PROFILE_TIMEOUT_SECONDS", async () => {
    const before = process.env.INTAKE_PROFILE_TIMEOUT_SECONDS;
    process.env.INTAKE_PROFILE_TIMEOUT_SECONDS = "1";
    try {
      const started = Date.now();
      const p = await buildProfile(
        {
          name: "Acme",
          url: "https://acme.example/",
          score: 3,
          category: "Infrastructure Clouds",
          description: "d",
        },
        { fetchPage: async () => null, callClaude: () => new Promise(() => {}) }
      );
      expect(p).toBeNull();
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      if (before === undefined) delete process.env.INTAKE_PROFILE_TIMEOUT_SECONDS;
      else process.env.INTAKE_PROFILE_TIMEOUT_SECONDS = before;
    }
  });

  it("buildProfile returns null on timeout", async () => {
    const p = await buildProfile(
      {
        name: "Acme",
        url: "https://acme.example/",
        score: 3,
        category: "Infrastructure Clouds",
        description: "d",
      },
      {
        timeoutMs: 20,
        fetchPage: async () => null,
        callClaude: () => new Promise(() => {}),
      }
    );
    expect(p).toBeNull();
  });

  it("buildProfile sends the ported prompt to claude-sonnet-5 and strips code fences", async () => {
    const call = vi.fn(async () => ({
      text: '```mdx\n---\ntagline: "Hi"\n---\n\n## Body\n```',
      stopReason: "end_turn",
    }));
    const p = await buildProfile(
      {
        name: "Acme",
        url: "https://acme.example/",
        score: 2,
        category: "Infrastructure Clouds",
        description: "Offers x.",
      },
      { fetchPage: async () => null, callClaude: call }
    );
    expect(p?.tagline).toBe("Hi");
    const req = (call.mock.calls[0] as unknown[])[0] as {
      model: string;
      system: string;
      prompt: string;
      maxTokens: number;
    };
    expect(req.model).toBe("claude-sonnet-5");
    expect(req.maxTokens).toBe(2048);
    expect(req.system).toMatch(/^You are a technical writer creating cloud provider profiles/);
    expect(req.prompt).toContain(
      "Inclusion score: 2/3. This provider meets 2 of 3 inclusion criteria"
    );
    expect(req.prompt).not.toContain("Page content");
  });
});
