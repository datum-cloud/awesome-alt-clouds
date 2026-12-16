import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { canTransition, TRANSITIONS } from "./status";
import {
  addEvidence,
  createBatch,
  createGraduationRequest,
  getBatchByToken,
  getGraduationByToken,
  transition,
} from "./repo";
import { hashIp, newToken } from "./tokens";

let t: TestDb;
const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "IP_HASH_SALT"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  process.env.IP_HASH_SALT = "salt";
  resetDb();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
});

async function oneSubmission(status = "evaluated"): Promise<number> {
  const { submissionIds } = await createBatch({
    urls: ["https://a.example.com"],
    notes: null,
    source: "form",
    ipHash: "h",
  });
  await t.client.execute({
    sql: "UPDATE submissions SET status = ? WHERE id = ?",
    args: [status, submissionIds[0]],
  });
  return submissionIds[0];
}

describe("status machine", () => {
  it("mirrors the allowed transitions", () => {
    expect(canTransition("queued", "evaluating")).toBe(true);
    expect(canTransition("approved", "queued")).toBe(false);
    expect(Object.keys(TRANSITIONS)).toHaveLength(9);
  });
});

describe("transition", () => {
  it("is compare-and-set: concurrent callers, exactly one wins", async () => {
    const id = await oneSubmission();
    const opts = { actor: "admin", action: "submission.approve" };
    const results = await Promise.all([
      transition("submissions", id, "evaluated", "approving", opts),
      transition("submissions", id, "evaluated", "approving", opts),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const { rows } = await t.client.execute({
      sql: "SELECT * FROM audit_log WHERE target_type='submission' AND target_id=?",
      args: [id],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toBe("admin");
    expect(rows[0].action).toBe("submission.approve");
    const p = JSON.parse(String(rows[0].payload));
    expect(p.from).toBe("evaluated");
    expect(p.to).toBe("approving");
    expect(typeof p.nonce).toBe("string");
  });

  it("returns false and writes no audit row when the row is not in src", async () => {
    const id = await oneSubmission("queued");
    expect(
      await transition("submissions", id, "evaluated", "approving", { actor: "a", action: "x" })
    ).toBe(false);
    const { rows } = await t.client.execute("SELECT * FROM audit_log");
    expect(rows).toHaveLength(0);
  });

  it("sets fields (JSON-encoded where needed) and status_changed_at", async () => {
    const id = await oneSubmission("evaluating");
    expect(
      await transition("submissions", id, "evaluating", "evaluated", {
        actor: "bot:evaluate",
        action: "submission.evaluate",
        fields: { score: 3, criteria: { pricing: true }, name: "X" },
      })
    ).toBe(true);
    const { rows } = await t.client.execute({
      sql: "SELECT score, criteria, name, status_changed_at FROM submissions WHERE id=?",
      args: [id],
    });
    expect(rows[0].score).toBe(3);
    expect(JSON.parse(String(rows[0].criteria))).toEqual({ pricing: true });
    expect(rows[0].status_changed_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });

  it("rejects illegal transitions, unknown tables and unknown fields", async () => {
    const o = { actor: "a", action: "x" };
    await expect(transition("submissions", 1, "approved", "queued", o)).rejects.toThrow(/illegal/);
    await expect(transition("clouds" as never, 1, "queued", "failed", o)).rejects.toThrow(/table/);
    await expect(
      transition("submissions", 1, "queued", "failed", { ...o, fields: { url: "x" } })
    ).rejects.toThrow(/unknown fields/);
  });
});

describe("createBatch", () => {
  it("dedupes normalized urls", async () => {
    const r = await createBatch({
      urls: [
        "https://Example.com/",
        "https://example.com",
        "https://example.com/#frag",
        "https://b.example.com/x",
      ],
      notes: "hi",
      source: "form",
      ipHash: "h",
    });
    expect(r.submissionIds).toHaveLength(2);
    const b = await getBatchByToken(r.token);
    expect(b?.batch.id).toBe(r.batchId);
    expect(b?.submissions.map((s) => s.url)).toEqual([
      "https://example.com/",
      "https://b.example.com/x",
    ]);
    expect(b?.submissions.every((s) => s.status === "queued")).toBe(true);
    expect(await getBatchByToken("nope")).toBeNull();
  });
});

describe("createBatch atomicity", () => {
  it("leaves no batch row when a submission insert fails", async () => {
    await t.client.execute(
      "CREATE TRIGGER boom BEFORE INSERT ON submissions BEGIN SELECT RAISE(ABORT, 'boom'); END"
    );
    await expect(
      createBatch({ urls: ["https://a.example.com"], notes: null, source: "form", ipHash: "h" })
    ).rejects.toThrow();
    const { rows } = await t.client.execute("SELECT id FROM submission_batches");
    expect(rows).toHaveLength(0);
  });
});

describe("graduation + evidence", () => {
  it("creates a graduation request found by token", async () => {
    await t.client.execute(
      "INSERT INTO clouds (slug, name, url, description, score, unverified, category, date_added) VALUES ('c','C','https://c.example.com','d',2,1,'Workload Cloud','2026-01-01')"
    );
    const c = await t.client.execute("SELECT id FROM clouds LIMIT 1");
    const cloudId = Number(c.rows[0].id);
    const g = await createGraduationRequest({
      cloudId,
      reason: "r",
      evidence: "e",
      source: "form",
      ipHash: "h",
    });
    const got = await getGraduationByToken(g.token);
    expect(got?.id).toBe(g.id);
    expect(got?.status).toBe("queued");
    expect(await getGraduationByToken("nope")).toBeNull();
  });

  it("adds watchlist evidence", async () => {
    await t.client.execute(
      "INSERT INTO watchlist (name,url,category,date_added,reason_not_qualifying,criteria_need,last_reviewed) VALUES ('W','https://w.example.com','c','d','r','n','l')"
    );
    const w = await t.client.execute("SELECT id FROM watchlist LIMIT 1");
    const id = await addEvidence({
      watchlistId: Number(w.rows[0].id),
      evidenceUrl: null,
      note: "n",
      ipHash: "h",
    });
    const { rows } = await t.client.execute({
      sql: "SELECT status, note FROM watchlist_evidence WHERE id=?",
      args: [id],
    });
    expect(rows[0].status).toBe("new");
  });
});

describe("tokens", () => {
  it("newToken is 43-char base64url and unique; hashIp is salted sha256", () => {
    const a = newToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newToken()).not.toBe(a);
    const h = hashIp("1.2.3.4");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    process.env.IP_HASH_SALT = "other";
    expect(hashIp("1.2.3.4")).not.toBe(h);
  });

  it("hashIp throws when IP_HASH_SALT is unset or empty", () => {
    delete process.env.IP_HASH_SALT;
    expect(() => hashIp("1.2.3.4")).toThrow(/IP_HASH_SALT/);
    process.env.IP_HASH_SALT = "";
    expect(() => hashIp("1.2.3.4")).toThrow(/IP_HASH_SALT/);
  });
});
