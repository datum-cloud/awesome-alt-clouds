/**
 * Intake repository. `transition()` mirrors `transition()` in scripts/lib/intake_repo.py:
 * compare-and-set UPDATE + audit_log insert in one batch, success detected by a per-call
 * nonce in the audit payload. Audit rows are byte-compatible with the Python ones.
 */
import { randomUUID } from "node:crypto";
import { getDb } from "../db";
import { canTransition } from "./status";
import { newToken } from "./tokens";

export type Table = "submissions" | "graduation_requests";

const TARGET_TYPE: Record<Table, string> = {
  submissions: "submission",
  graduation_requests: "graduation",
};
const ALLOWED_FIELDS: Record<Table, Set<string>> = {
  submissions: new Set([
    "name",
    "score",
    "criteria",
    "category",
    "tags",
    "report_md",
    "suggested",
    "overrides",
    "reject_reason",
    "last_error",
    "evaluated_at",
    "decided_at",
    "cloud_id",
    "decision",
  ]),
  graduation_requests: new Set([
    "score",
    "criteria",
    "report_md",
    "target_category",
    "reject_reason",
    "last_error",
  ]),
};
const JSON_FIELDS = new Set(["criteria", "tags", "suggested", "overrides"]);

function now(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export interface TransitionOpts {
  actor: string;
  action: string;
  fields?: Record<string, unknown>;
}

export async function transition(
  table: Table,
  id: number,
  src: string,
  dst: string,
  { actor, action, fields = {} }: TransitionOpts
): Promise<boolean> {
  if (!(table in TARGET_TYPE)) throw new Error(`unknown table '${table}'`);
  if (!canTransition(src, dst)) throw new Error(`illegal transition '${src}' -> '${dst}'`);
  const bad = Object.keys(fields).filter((k) => !ALLOWED_FIELDS[table].has(k));
  if (bad.length) throw new Error(`unknown fields for ${table}: ${bad.sort().join(", ")}`);
  const ts = now();
  const sets = ["status = ?", "status_changed_at = ?"];
  const args: (string | number | null)[] = [dst, ts];
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = ?`);
    args.push(JSON_FIELDS.has(k) ? JSON.stringify(v) : (v as string | number | null));
  }
  args.push(id, src);
  const nonce = randomUUID().replaceAll("-", "");
  // Same spacing as Python's json.dumps so py and TS rows are indistinguishable.
  const payload = `{"from": ${JSON.stringify(src)}, "to": ${JSON.stringify(dst)}, "nonce": "${nonce}"}`;
  const db = await getDb();
  await db.batch(
    [
      { sql: `UPDATE ${table} SET ${sets.join(", ")} WHERE id = ? AND status = ?`, args },
      {
        sql:
          "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)" +
          " SELECT ?, ?, ?, ?, ?, ? WHERE changes() > 0",
        args: [actor, action, TARGET_TYPE[table], id, payload, ts],
      },
    ],
    "write"
  );
  const { rows } = await db.execute({
    sql: "SELECT 1 AS x FROM audit_log WHERE target_type = ? AND target_id = ? AND payload = ? LIMIT 1",
    args: [TARGET_TYPE[table], id, payload],
  });
  return rows.length > 0;
}

/** Lowercase host, drop fragment, default port and trailing-slash-only paths differences. */
export function normalizeUrl(raw: string): string {
  const u = new URL(raw.trim());
  u.hash = "";
  if (
    (u.protocol === "https:" && u.port === "443") ||
    (u.protocol === "http:" && u.port === "80")
  ) {
    u.port = "";
  }
  return u.toString();
}

type Row = Record<string, unknown>;

export async function createBatch(input: {
  urls: string[];
  notes: string | null;
  source: "form" | "issue-import";
  ipHash: string | null;
}): Promise<{ batchId: number; token: string; submissionIds: number[] }> {
  const urls: string[] = [];
  for (const raw of input.urls) {
    const n = normalizeUrl(raw);
    if (!urls.includes(n)) urls.push(n);
  }
  if (urls.length === 0) throw new Error("no urls");
  const db = await getDb();
  const token = newToken();
  const ts = now();
  await db.batch(
    [
      {
        sql: "INSERT INTO submission_batches (token, notes, source, ip_hash, created_at) VALUES (?, ?, ?, ?, ?)",
        args: [token, input.notes, input.source, input.ipHash, ts],
      },
      ...urls.map((url) => ({
        sql:
          "INSERT INTO submissions (url, batch_id, status, status_changed_at, evaluated_at)" +
          " VALUES (?, (SELECT id FROM submission_batches WHERE token = ?), 'queued', ?, ?)",
        args: [url, token, ts, ts],
      })),
    ],
    "write"
  );
  const { rows } = await db.execute({
    sql:
      "SELECT s.id AS id, s.batch_id AS batch_id FROM submissions s" +
      " JOIN submission_batches b ON b.id = s.batch_id WHERE b.token = ? ORDER BY s.id",
    args: [token],
  });
  return {
    batchId: Number(rows[0].batch_id),
    token,
    submissionIds: rows.map((r) => Number(r.id)),
  };
}

export async function getBatchByToken(token: string): Promise<{
  batch: Row & { id: number };
  submissions: (Row & { id: number; url: string; status: string })[];
} | null> {
  const db = await getDb();
  const b = await db.execute({
    sql: "SELECT id, token, notes, source, created_at FROM submission_batches WHERE token = ?",
    args: [token],
  });
  if (!b.rows.length) return null;
  const batch = { ...b.rows[0] } as unknown as Row & { id: number };
  const s = await db.execute({
    sql:
      "SELECT id, url, name, score, criteria, category, tags, status, reject_reason, last_error," +
      " report_md, status_changed_at FROM submissions WHERE batch_id = ? ORDER BY id",
    args: [Number(batch.id)],
  });
  return {
    batch,
    submissions: s.rows.map((r) => ({ ...r })) as unknown as (Row & {
      id: number;
      url: string;
      status: string;
    })[],
  };
}

export async function createGraduationRequest(input: {
  cloudId: number;
  reason: string | null;
  evidence: string | null;
  source: "form" | "extension" | "issue-import";
  ipHash: string | null;
}): Promise<{ id: number; token: string }> {
  const db = await getDb();
  const token = newToken();
  const ts = now();
  const res = await db.execute({
    sql:
      "INSERT INTO graduation_requests (cloud_id, token, reason, evidence, source, status, ip_hash," +
      " created_at, status_changed_at) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)",
    args: [input.cloudId, token, input.reason, input.evidence, input.source, input.ipHash, ts, ts],
  });
  return { id: Number(res.lastInsertRowid), token };
}

export async function getGraduationByToken(
  token: string
): Promise<(Row & { id: number; status: string }) | null> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT id, cloud_id, token, reason, evidence, source, status, score, criteria, report_md," +
      " target_category, reject_reason, last_error, created_at, status_changed_at" +
      " FROM graduation_requests WHERE token = ?",
    args: [token],
  });
  return rows.length ? ({ ...rows[0] } as unknown as Row & { id: number; status: string }) : null;
}

export async function addEvidence(input: {
  watchlistId: number;
  evidenceUrl: string | null;
  note: string;
  ipHash: string | null;
}): Promise<number> {
  const db = await getDb();
  const res = await db.execute({
    sql: "INSERT INTO watchlist_evidence (watchlist_id, evidence_url, note, ip_hash, created_at) VALUES (?, ?, ?, ?, ?)",
    args: [input.watchlistId, input.evidenceUrl, input.note, input.ipHash, now()],
  });
  return Number(res.lastInsertRowid);
}
