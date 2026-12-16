import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../../db";
import { createTestDb, type TestDb } from "../../data/test-db";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("../dispatch", () => ({ dispatch: (...a: unknown[]) => dispatchMock(...a) }));

import { approve, loadGraduation } from "../../admin/graduations";
import { approveGraduation } from "./approve-graduation";
import type { ServiceResult } from "../evaluate/evaluate-service";
import { evaluateGraduationRow } from "../evaluate/evaluate-graduation";

let t: TestDb;
const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "INTAKE_RUNNER"] as const;
const saved: Record<string, string | undefined> = {};
const WORKLOAD = "Workload Clouds";
const SERVICE = "Service Clouds";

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

const rows = async (sql: string, args: (string | number)[] = []) =>
  (await t.client.execute({ sql, args })).rows;

let n = 0;
async function cloud(unverified = 1, tags: string[] = ["vector"]): Promise<number> {
  n += 1;
  const r = await t.client.execute({
    sql: "INSERT INTO clouds (slug, name, url, description, score, unverified, category, date_added) VALUES (?, 'Turbopuffer', ?, 'Fast vectors.', 2, ?, ?, '2026-01-01') RETURNING id",
    args: [`turbopuffer-${n}`, `https://turbopuffer${n}.example/`, unverified, WORKLOAD],
  });
  const id = Number(r.rows[0].id);
  for (const [i, tag] of tags.entries()) {
    await t.client.execute({
      sql: "INSERT INTO cloud_tags (cloud_id, tag, position) VALUES (?, ?, ?)",
      args: [id, tag, i],
    });
  }
  return id;
}
async function request(
  cloudId: number,
  status = "queued",
  extra: { score?: number; target?: string | null; suggested?: unknown } = {}
): Promise<number> {
  n += 1;
  const r = await t.client.execute({
    sql: "INSERT INTO graduation_requests (cloud_id, token, source, status, created_at, status_changed_at, score, target_category, suggested) VALUES (?, ?, 'form', ?, 'x', '2026-01-01T00:00:00Z', ?, ?, ?) RETURNING id",
    args: [
      cloudId,
      `g${n}`,
      status,
      extra.score ?? null,
      extra.target ?? null,
      JSON.stringify(extra.suggested ?? {}),
    ],
  });
  return Number(r.rows[0].id);
}

function result(score: number): ServiceResult {
  const c = (name: string, passed: boolean) => ({ name, passed, evidence: "x" });
  return {
    url: "u",
    companyName: "Turbopuffer",
    score,
    criteria: [
      c("Transparent Public Pricing", score >= 1),
      c("Usage-based Self-Service", score >= 2),
      c("Production Indicators", score >= 3),
    ],
    fetchFailed: false,
    fetchMethod: "direct",
    pageContent: "page",
  };
}
const meta = (m: Record<string, unknown>) => async () =>
  ({ name: "Turbopuffer", description: "d", ...m }) as never;

describe("evaluateGraduationRow", () => {
  it("evaluates against the cloud's own URL and never touches the cloud", async () => {
    const cid = await cloud();
    const gid = await request(cid);
    const seen: string[] = [];
    const out = await evaluateGraduationRow(gid, {
      evaluate: async (url) => (seen.push(url), result(3)),
      generate: meta({ category: WORKLOAD, tags: ["vector", "open-source"] }),
    });
    expect(out).toBe("evaluated");
    expect(seen).toEqual([`https://turbopuffer${n - 1}.example/`]);
    const [g] = await rows("SELECT * FROM graduation_requests WHERE id = ?", [gid]);
    expect(g).toMatchObject({
      status: "evaluated",
      score: 3,
      target_category: WORKLOAD,
      last_error: null,
    });
    expect(JSON.parse(String(g.criteria))).toEqual({
      pricing: true,
      self_service: true,
      sla: true,
    });
    expect(JSON.parse(String(g.suggested)).tags).toEqual(["vector", "open-source"]);
    expect(String(g.report_md)).toContain("Turbopuffer");
    const actions = (await rows("SELECT action FROM audit_log ORDER BY id")).map((r) => r.action);
    expect(actions).toEqual(["graduation.evaluate_start", "graduation.evaluate_finish"]);
    expect((await rows("SELECT unverified FROM clouds WHERE id = ?", [cid]))[0].unverified).toBe(1);
  });

  it("a category suggestion is validated and the tags follow it", async () => {
    const cid = await cloud();
    const gid = await request(cid);
    await evaluateGraduationRow(gid, {
      evaluate: async () => result(3),
      generate: meta({ category: SERVICE, tags: ["vector", "gpu"] }),
    });
    const [g] = await rows(
      "SELECT target_category, suggested FROM graduation_requests WHERE id = ?",
      [gid]
    );
    expect(g.target_category).toBe(SERVICE);
    expect(JSON.parse(String(g.suggested)).tags).toEqual(["gpu"]);

    const gid2 = await request(cid);
    await evaluateGraduationRow(gid2, {
      evaluate: async () => result(3),
      generate: meta({ category: "Nope Clouds", tags: [] }),
    });
    expect(
      (await rows("SELECT target_category FROM graduation_requests WHERE id = ?", [gid2]))[0]
        .target_category
    ).toBe(WORKLOAD);
  });

  it("invalid model tags keep the cloud's existing tags", async () => {
    const gid = await request(await cloud());
    await evaluateGraduationRow(gid, {
      evaluate: async () => result(3),
      generate: meta({ category: WORKLOAD, tags: ["not-a-tag"] }),
    });
    const [g] = await rows("SELECT suggested FROM graduation_requests WHERE id = ?", [gid]);
    expect(JSON.parse(String(g.suggested)).tags).toEqual(["vector"]);
  });

  it("an already verified cloud ends duplicate without fetching", async () => {
    const gid = await request(await cloud(0));
    const evaluate = vi.fn();
    expect(await evaluateGraduationRow(gid, { evaluate })).toBe("duplicate");
    expect(evaluate).not.toHaveBeenCalled();
    expect(
      String(
        (await rows("SELECT report_md FROM graduation_requests WHERE id = ?", [gid]))[0].report_md
      )
    ).toContain("Already verified");
  });

  it("any exception marks the row failed with the error", async () => {
    const gid = await request(await cloud());
    const out = await evaluateGraduationRow(gid, {
      evaluate: async () => {
        throw new Error("fetch exploded");
      },
    });
    expect(out).toBe("failed");
    const [g] = await rows("SELECT status, last_error FROM graduation_requests WHERE id = ?", [
      gid,
    ]);
    expect(g.status).toBe("failed");
    expect(String(g.last_error)).toContain("fetch exploded");
  });

  it("a row that is not queued is skipped", async () => {
    const gid = await request(await cloud(), "evaluated");
    expect(await evaluateGraduationRow(gid, { evaluate: vi.fn() })).toBe("skipped");
    expect(await rows("SELECT 1 FROM audit_log")).toHaveLength(0);
  });
});

describe("approveGraduation", () => {
  it("clears the flag, refreshes score and tags, moves the category, in one batch", async () => {
    const cid = await cloud();
    const gid = await request(cid, "evaluated", {
      score: 3,
      target: SERVICE,
      suggested: { tags: ["gpu", "vector"] },
    });
    const r = await approveGraduation((await loadGraduation(gid))!, "octo", undefined);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "approved" });
    const [c] = await rows("SELECT * FROM clouds WHERE id = ?", [cid]);
    expect(c).toMatchObject({
      unverified: 0,
      score: 3,
      category: SERVICE,
      name: "Turbopuffer",
      description: "Fast vectors.",
    });
    const tags = (
      await rows("SELECT tag FROM cloud_tags WHERE cloud_id = ? ORDER BY position", [cid])
    ).map((x) => x.tag);
    expect(tags).toEqual(["gpu"]); // workload tag dropped outside Workload Clouds
    expect(
      (await rows("SELECT status FROM graduation_requests WHERE id = ?", [gid]))[0].status
    ).toBe("approved");
    expect(dispatchMock).toHaveBeenCalledWith("data-changed", {});
  });

  it("empty suggested tags keep the existing ones", async () => {
    const cid = await cloud(1, ["vector", "open-source"]);
    const gid = await request(cid, "evaluated", { score: 2, suggested: { tags: [] } });
    await approveGraduation((await loadGraduation(gid))!, "octo", undefined);
    const tags = (
      await rows("SELECT tag FROM cloud_tags WHERE cloud_id = ? ORDER BY position", [cid])
    ).map((x) => x.tag);
    expect(tags).toEqual(["vector", "open-source"]);
  });

  it("aborts everything when the cloud was graduated after the precheck", async () => {
    const cid = await cloud();
    const gid = await request(cid, "evaluated", { score: 3, suggested: { tags: ["gpu"] } });
    const row = (await loadGraduation(gid))!;
    await t.client.execute({
      sql: "UPDATE clouds SET unverified = 0, score = 2 WHERE id = ?",
      args: [cid],
    });
    const r = await approveGraduation(row, "octo", undefined);
    expect(r.status).toBe(409);
    const [g] = await rows("SELECT status, last_error FROM graduation_requests WHERE id = ?", [
      gid,
    ]);
    expect(g.status).toBe("evaluated");
    expect(g.last_error).not.toBeNull();
    expect((await rows("SELECT score FROM clouds WHERE id = ?", [cid]))[0].score).toBe(2);
    expect(
      (await rows("SELECT tag FROM cloud_tags WHERE cloud_id = ?", [cid])).map((x) => x.tag)
    ).toEqual(["vector"]);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("a lost compare-and-set writes nothing", async () => {
    const cid = await cloud();
    const gid = await request(cid, "evaluated", { score: 3, suggested: { tags: ["gpu"] } });
    const row = (await loadGraduation(gid))!;
    await t.client.execute({
      sql: "UPDATE graduation_requests SET status = 'rejected' WHERE id = ?",
      args: [gid],
    });
    const r = await approveGraduation(row, "octo", undefined);
    expect(r.status).toBe(409);
    expect((await rows("SELECT unverified FROM clouds WHERE id = ?", [cid]))[0].unverified).toBe(1);
  });

  it("refuses a score below 2", async () => {
    const gid = await request(await cloud(), "evaluated", { score: 1 });
    expect((await approveGraduation((await loadGraduation(gid))!, "octo", undefined)).status).toBe(
      400
    );
  });

  it("the admin Approve action graduates inside the request in server mode", async () => {
    const cid = await cloud();
    const gid = await request(cid, "evaluated", { score: 3, suggested: { tags: ["vector"] } });
    const r = await approve((await loadGraduation(gid))!, "octo", undefined);
    expect(r.body).toMatchObject({ status: "approved" });
    expect(dispatchMock).not.toHaveBeenCalledWith("approve-graduation", expect.anything());
  });
});
