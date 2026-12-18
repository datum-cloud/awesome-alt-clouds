/** Read queries for the admin console pages. */
import { getDb } from "../db";
import { TRANSITIONS, type Status } from "../intake/status";
import { idFromQuery, likePattern } from "./search";

export const STATUSES = Object.keys(TRANSITIONS) as Status[];
export const PAGE_SIZE = 50;
export const AUDIT_LIMIT = 200;

export function isStatus(v: unknown): v is Status {
  return typeof v === "string" && (STATUSES as string[]).includes(v);
}

/** Positive integer from a path/query value, else null. */
export function parseId(v: unknown): number | null {
  return typeof v === "string" && /^[1-9]\d{0,14}$/.test(v) ? Number(v) : null;
}

export async function statusCounts(
  table: "submissions" | "graduation_requests" = "submissions"
): Promise<Record<string, number>> {
  const db = await getDb();
  // `table` is a closed union, never request input.
  const { rows } = await db.execute(`SELECT status, count(*) AS n FROM ${table} GROUP BY status`);
  const out: Record<string, number> = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const r of rows) out[String(r.status)] = Number(r.n);
  return out;
}

export interface SubmissionListItem {
  id: number;
  url: string;
  name: string | null;
  score: number | null;
  status: string;
  statusChangedAt: string | null;
  /** Whether the linked cloud is unpublished; null when the submission has no cloud. */
  cloudHidden: boolean | null;
  /** Slug of the linked cloud (approved submissions), else null. */
  cloudSlug: string | null;
}

export async function listSubmissions(
  status: Status | null,
  page: number,
  q: string | null = null
): Promise<{ items: SubmissionListItem[]; hasMore: boolean; total: number }> {
  const db = await getDb();
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (status) {
    where.push("s.status = ?");
    args.push(status);
  }
  if (q) {
    const like = likePattern(q);
    where.push("(s.name LIKE ? ESCAPE '\\' OR s.url LIKE ? ESCAPE '\\' OR s.id = ?)");
    args.push(like, like, idFromQuery(q) ?? -1);
  }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const count = await db.execute({
    sql: `SELECT count(*) AS n FROM submissions s${whereSql}`,
    args,
  });
  // One extra row tells whether there is a next page.
  const { rows } = await db.execute({
    sql:
      "SELECT s.id AS id, s.url AS url, s.name AS name, s.score AS score, s.status AS status," +
      " s.status_changed_at AS status_changed_at, c.hidden AS hidden, c.slug AS slug" +
      " FROM submissions s LEFT JOIN clouds c ON c.id = s.cloud_id" +
      whereSql +
      " ORDER BY s.id DESC LIMIT ? OFFSET ?",
    args: [...args, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE],
  });
  const items = rows.slice(0, PAGE_SIZE).map((r) => ({
    id: Number(r.id),
    url: String(r.url),
    name: r.name == null ? null : String(r.name),
    score: r.score == null ? null : Number(r.score),
    status: String(r.status),
    statusChangedAt: r.status_changed_at == null ? null : String(r.status_changed_at),
    cloudHidden: r.hidden == null ? null : Number(r.hidden) === 1,
    cloudSlug: r.slug == null ? null : String(r.slug),
  }));
  return { items, hasMore: rows.length > PAGE_SIZE, total: Number(count.rows[0].n) };
}

export interface SubmissionDetail extends SubmissionListItem {
  criteria: unknown;
  category: string | null;
  tags: string[];
  reportMd: string | null;
  rejectReason: string | null;
  lastError: string | null;
  suggested: Record<string, unknown>;
  overrides: Record<string, unknown>;
  cloudId: number | null;
  cloudSlug: string | null;
  createdAt: string | null;
}

function json(raw: unknown, fallback: unknown): unknown {
  try {
    return JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export async function getSubmissionDetail(id: number): Promise<SubmissionDetail | null> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT s.id AS id, s.url AS url, s.name AS name, s.score AS score, s.status AS status," +
      " s.status_changed_at AS status_changed_at, s.criteria AS criteria, s.category AS category," +
      " s.tags AS tags, s.report_md AS report_md, s.reject_reason AS reject_reason," +
      " s.last_error AS last_error, s.suggested AS suggested, s.overrides AS overrides," +
      " s.cloud_id AS cloud_id, s.evaluated_at AS evaluated_at, c.hidden AS hidden, c.slug AS cloud_slug" +
      " FROM submissions s LEFT JOIN clouds c ON c.id = s.cloud_id WHERE s.id = ?",
    args: [id],
  });
  if (!rows.length) return null;
  const r = rows[0];
  const tags = json(r.tags, []);
  return {
    id: Number(r.id),
    url: String(r.url),
    name: r.name == null ? null : String(r.name),
    score: r.score == null ? null : Number(r.score),
    status: String(r.status),
    statusChangedAt: r.status_changed_at == null ? null : String(r.status_changed_at),
    criteria: json(r.criteria, {}),
    category: r.category == null ? null : String(r.category),
    tags: Array.isArray(tags) ? tags.map(String) : [],
    reportMd: r.report_md == null ? null : String(r.report_md),
    rejectReason: r.reject_reason == null ? null : String(r.reject_reason),
    lastError: r.last_error == null ? null : String(r.last_error),
    suggested: obj(json(r.suggested, {})),
    overrides: obj(json(r.overrides, {})),
    cloudId: r.cloud_id == null ? null : Number(r.cloud_id),
    cloudHidden: r.hidden == null ? null : Number(r.hidden) === 1,
    cloudSlug: r.cloud_slug == null ? null : String(r.cloud_slug),
    createdAt: r.evaluated_at == null ? null : String(r.evaluated_at),
  };
}

export interface GraduationListItem {
  id: number;
  cloudName: string | null;
  cloudSlug: string | null;
  score: number | null;
  status: string;
  source: string;
  statusChangedAt: string | null;
}

export async function listGraduations(
  status: Status | null,
  page: number
): Promise<{ items: GraduationListItem[]; hasMore: boolean }> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT g.id AS id, c.name AS cloud_name, c.slug AS cloud_slug, g.score AS score, g.status AS status," +
      " g.source AS source, g.status_changed_at AS status_changed_at FROM graduation_requests g" +
      " LEFT JOIN clouds c ON c.id = g.cloud_id" +
      (status ? " WHERE g.status = ?" : "") +
      " ORDER BY g.id DESC LIMIT ? OFFSET ?",
    args: [...(status ? [status] : []), PAGE_SIZE + 1, (page - 1) * PAGE_SIZE],
  });
  const items = rows.slice(0, PAGE_SIZE).map((r) => ({
    id: Number(r.id),
    cloudName: r.cloud_name == null ? null : String(r.cloud_name),
    cloudSlug: r.cloud_slug == null ? null : String(r.cloud_slug),
    score: r.score == null ? null : Number(r.score),
    status: String(r.status),
    source: String(r.source),
    statusChangedAt: r.status_changed_at == null ? null : String(r.status_changed_at),
  }));
  return { items, hasMore: rows.length > PAGE_SIZE };
}

export interface GraduationDetail extends GraduationListItem {
  cloudId: number;
  cloudUrl: string | null;
  cloudCategory: string | null;
  cloudUnverified: boolean;
  reason: string | null;
  evidence: string | null;
  criteria: unknown;
  reportMd: string | null;
  targetCategory: string | null;
  suggested: Record<string, unknown>;
  rejectReason: string | null;
  lastError: string | null;
  createdAt: string | null;
  evaluatedAt: string | null;
}

export async function getGraduationDetail(id: number): Promise<GraduationDetail | null> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT g.id AS id, g.cloud_id AS cloud_id, g.status AS status, g.source AS source, g.score AS score," +
      " g.status_changed_at AS status_changed_at, g.reason AS reason, g.evidence AS evidence," +
      " g.criteria AS criteria, g.report_md AS report_md, g.target_category AS target_category," +
      " g.suggested AS suggested, g.reject_reason AS reject_reason, g.last_error AS last_error," +
      " g.created_at AS created_at, g.evaluated_at AS evaluated_at, c.name AS cloud_name," +
      " c.slug AS cloud_slug, c.url AS cloud_url, c.category AS cloud_category, c.unverified AS unverified" +
      " FROM graduation_requests g LEFT JOIN clouds c ON c.id = g.cloud_id WHERE g.id = ?",
    args: [id],
  });
  if (!rows.length) return null;
  const r = rows[0];
  const str = (v: unknown) => (v == null ? null : String(v));
  return {
    id: Number(r.id),
    cloudId: Number(r.cloud_id),
    cloudName: str(r.cloud_name),
    cloudSlug: str(r.cloud_slug),
    cloudUrl: str(r.cloud_url),
    cloudCategory: str(r.cloud_category),
    cloudUnverified: Number(r.unverified) === 1,
    score: r.score == null ? null : Number(r.score),
    status: String(r.status),
    source: String(r.source),
    statusChangedAt: str(r.status_changed_at),
    reason: str(r.reason),
    evidence: str(r.evidence),
    criteria: json(r.criteria, {}),
    reportMd: str(r.report_md),
    targetCategory: str(r.target_category),
    suggested: obj(json(r.suggested, {})),
    rejectReason: str(r.reject_reason),
    lastError: str(r.last_error),
    createdAt: str(r.created_at),
    evaluatedAt: str(r.evaluated_at),
  };
}

export interface AuditItem {
  id: number;
  actor: string;
  action: string;
  targetType: string;
  targetId: number;
  payload: string;
  createdAt: string;
}

export async function latestAudit(limit = AUDIT_LIMIT): Promise<AuditItem[]> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql: "SELECT id, actor, action, target_type, target_id, payload, created_at FROM audit_log ORDER BY id DESC LIMIT ?",
    args: [limit],
  });
  return rows.map((r) => ({
    id: Number(r.id),
    actor: String(r.actor),
    action: String(r.action),
    targetType: String(r.target_type),
    targetId: Number(r.target_id),
    payload: String(r.payload),
    createdAt: String(r.created_at),
  }));
}
