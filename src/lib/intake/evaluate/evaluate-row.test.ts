import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../../db";
import { createTestDb, type TestDb } from "../../data/test-db";
import { createBatch } from "../repo";
import { evaluateSubmissionRow } from "./evaluate-row";
import type { Metadata, ServiceResult } from "./evaluate-service";
import { UnsafeUrlError } from "./safe-fetch";

let t: TestDb;
const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "ANTHROPIC_API_KEY"] as const;
const saved: Record<string, string | undefined> = {};
const KEY = "sk-test-123";

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  process.env.ANTHROPIC_API_KEY = KEY;
  resetDb();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
});

async function seed(url = "https://acme.example/"): Promise<number> {
  const b = await createBatch({ urls: [url], notes: null, source: "form", ipHash: null });
  return b.submissionIds[0];
}
async function row(id: number) {
  const { rows } = await t.client.execute({
    sql: "SELECT * FROM submissions WHERE id = ?",
    args: [id],
  });
  return rows[0] as Record<string, unknown>;
}
async function audit(id: number) {
  const { rows } = await t.client.execute({
    sql: "SELECT action FROM audit_log WHERE target_type = 'submission' AND target_id = ? ORDER BY id",
    args: [id],
  });
  return rows.map((r) => String(r.action));
}

const metadata: Metadata = {
  name: "Acme",
  description: "Provides GPU cloud.",
  category: "Workload Clouds",
  tags: ["batch-gpu"],
};
const goodResult = (over: Partial<ServiceResult> = {}): ServiceResult => ({
  url: "https://acme.example/",
  companyName: "Acme Co",
  score: 2,
  criteria: [
    {
      name: "Transparent Public Pricing",
      passed: true,
      evidence: "Pricing page found at https://acme.example/pricing",
    },
    { name: "Usage-based Self-Service", passed: true, evidence: "Self-service signup available" },
    { name: "Production Indicators", passed: false, evidence: "No SLA or status page found" },
  ],
  fetchFailed: false,
  fetchMethod: "jina",
  aiMetadata: metadata,
  pageContent: "page text",
  ...over,
});
const lookup = async () => ["8.8.8.8"];
const noNetwork = vi.fn<typeof fetch>(async () => new Response("ok"));

describe("evaluateSubmissionRow", () => {
  it("evaluates a queued row and records everything the admin needs", async () => {
    const id = await seed();
    const evaluate = vi.fn(async () => goodResult());
    const outcome = await evaluateSubmissionRow(id, { evaluate, fetchImpl: noNetwork, lookup });
    expect(outcome).toBe("evaluated");
    const r = await row(id);
    expect(r.status).toBe("evaluated");
    expect(r.name).toBe("Acme");
    expect(r.score).toBe(2);
    expect(JSON.parse(String(r.criteria))).toEqual({
      pricing: true,
      self_service: true,
      sla: false,
    });
    expect(r.category).toBe("Workload Clouds");
    expect(JSON.parse(String(r.tags))).toEqual(["batch-gpu"]);
    expect(JSON.parse(String(r.suggested))).toEqual({
      name: "Acme",
      description: "Provides GPU cloud.",
      category: "Workload Clouds",
      tags: ["batch-gpu"],
    });
    expect(String(r.report_md)).toContain("### Acme");
    expect(String(r.report_md)).toContain("**URL:** https://acme.example/");
    expect(r.decision).toBe("pending");
    expect(r.last_error).toBeNull();
    expect(String(r.evaluated_at)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(await audit(id)).toEqual(["evaluate.start", "evaluate.finish"]);
  });

  it("a cancelled evaluation never writes its result", async () => {
    const id = await seed();
    const ctrl = new AbortController();
    const evaluate = vi.fn(async () => {
      ctrl.abort(); // the request deadline fired while the work was running
      return goodResult();
    });
    const outcome = await evaluateSubmissionRow(id, {
      evaluate,
      fetchImpl: noNetwork,
      lookup,
      signal: ctrl.signal,
    });
    expect(outcome).toBe("failed");
    expect((await row(id)).status).toBe("failed");
    expect(await audit(id)).not.toContain("evaluate.finish");
  });

  it("marks an exact-domain duplicate without evaluating", async () => {
    await t.client.execute(
      "INSERT INTO clouds (slug, name, url, description, score, category) VALUES ('listed','Listed Co','https://www.acme.example/','d',3,'Service Clouds')"
    );
    const id = await seed();
    const evaluate = vi.fn(async () => goodResult());
    expect(await evaluateSubmissionRow(id, { evaluate, fetchImpl: noNetwork, lookup })).toBe(
      "duplicate"
    );
    expect(evaluate).not.toHaveBeenCalled();
    const r = await row(id);
    expect(r.status).toBe("duplicate");
    expect(r.decision).toBe("duplicate");
    expect(String(r.report_md)).toBe(
      "## Duplicate\n\nThis service is already listed: **[Listed Co](https://www.acme.example/)** shares the same domain.\n"
    );
    expect(await audit(id)).toEqual(["evaluate.start", "evaluate.duplicate"]);
  });

  it("marks a redirect duplicate", async () => {
    await t.client.execute(
      "INSERT INTO clouds (slug, name, url, description, score, category) VALUES ('new','New Co','https://new.example/','d',3,'Service Clouds')"
    );
    const id = await seed("https://old.example/");
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      String(input).startsWith("https://old.example")
        ? new Response(null, { status: 301, headers: { Location: "https://new.example/" } })
        : new Response("ok")
    );
    const outcome = await evaluateSubmissionRow(id, { evaluate: vi.fn(), fetchImpl, lookup });
    expect(outcome).toBe("duplicate");
    expect(String((await row(id)).report_md)).toContain(
      "shares a domain it redirects to (confirmed via HTTP redirect)."
    );
  });

  it("skips a row that is not queued and changes nothing", async () => {
    const id = await seed();
    await t.client.execute({
      sql: "UPDATE submissions SET status = 'evaluated' WHERE id = ?",
      args: [id],
    });
    const evaluate = vi.fn(async () => goodResult());
    expect(await evaluateSubmissionRow(id, { evaluate, fetchImpl: noNetwork, lookup })).toBe(
      "skipped"
    );
    expect(evaluate).not.toHaveBeenCalled();
    expect((await row(id)).status).toBe("evaluated");
    expect(await audit(id)).toEqual([]);
  });

  it("rejects an unknown id", async () => {
    await expect(evaluateSubmissionRow(9999, { evaluate: vi.fn() })).rejects.toThrow(/9999/);
  });

  it("records a refused URL as failed with a short error", async () => {
    const id = await seed();
    const evaluate = vi.fn(async () => {
      throw new UnsafeUrlError("acme.example resolves to a non-public address");
    });
    expect(await evaluateSubmissionRow(id, { evaluate, fetchImpl: noNetwork, lookup })).toBe(
      "failed"
    );
    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(String(r.last_error)).toBe(
      "UnsafeUrlError: acme.example resolves to a non-public address"
    );
    expect(await audit(id)).toEqual(["evaluate.start", "evaluate.fail"]);
  });

  it("never stores the API key and truncates last_error to 500 characters", async () => {
    const id = await seed();
    const evaluate = vi.fn(async () => {
      throw new Error(`boom ${KEY} ${"x".repeat(900)}`);
    });
    expect(await evaluateSubmissionRow(id, { evaluate, fetchImpl: noNetwork, lookup })).toBe(
      "failed"
    );
    const err = String((await row(id)).last_error);
    expect(err).not.toContain(KEY);
    expect(err.length).toBeLessThanOrEqual(500);
  });

  it("asks for metadata when the evaluation produced none, and uses it", async () => {
    const id = await seed();
    const evaluate = vi.fn(async () => goodResult({ aiMetadata: null }));
    const generate = vi.fn(async () => metadata);
    expect(
      await evaluateSubmissionRow(id, { evaluate, generate, fetchImpl: noNetwork, lookup })
    ).toBe("evaluated");
    expect(generate).toHaveBeenCalledWith("https://acme.example/", "page text", expect.anything());
    expect((await row(id)).name).toBe("Acme");
  });

  it("falls back to the scraped company name when there is no metadata at all", async () => {
    const id = await seed();
    const evaluate = vi.fn(async () => goodResult({ aiMetadata: null }));
    const generate = vi.fn(async () => null);
    await evaluateSubmissionRow(id, { evaluate, generate, fetchImpl: noNetwork, lookup });
    const r = await row(id);
    expect(r.name).toBe("Acme Co");
    expect(r.category).toBeNull();
    expect(JSON.parse(String(r.tags))).toEqual([]);
    expect(JSON.parse(String(r.suggested))).toEqual({
      name: "Acme Co",
      description: null,
      category: null,
      tags: [],
    });
  });

  it("appends a similar-name note and a watchlist note to the report", async () => {
    await t.client.execute(
      "INSERT INTO clouds (slug, name, url, description, score, category) VALUES ('acme-cloud','Acme Cloud','https://acmecloud.dev/','d',3,'Service Clouds')"
    );
    await t.client.execute({
      sql: "INSERT INTO watchlist (name, url, category, date_added, reason_not_qualifying, criteria_need, last_reviewed) VALUES (?,?,?,?,?,?,?)",
      args: [
        "Acme WL",
        "https://acme.example/",
        "Service Clouds",
        "2026-01-01",
        "r",
        "pricing",
        "2026-01-02",
      ],
    });
    const id = await seed();
    const evaluate = vi.fn(async () => goodResult());
    await evaluateSubmissionRow(id, { evaluate, fetchImpl: noNetwork, lookup });
    const md = String((await row(id)).report_md);
    expect(md).toContain("\n---\n\n");
    expect(md).toContain(
      "Possible duplicate of **Acme Cloud** (https://acmecloud.dev/): similar name."
    );
    expect(md).toContain("On the watchlist as **Acme WL** (needed: pricing).");
  });
});
