/**
 * Admin actions on watchlist candidates: triage of submitted evidence (accept / dismiss) and
 * "promote" (queue a prefilled submission for the candidate's URL). Every write inserts its
 * `audit_log` row in the SAME `db.batch` as the data change. The route
 * (src/pages/api/awesome/watchlist/[id].ts) only parses the request and maps results to HTTP.
 */
import { getDb } from "../db";
import { dispatch } from "../intake/dispatch";
import { checkPublicUrl } from "../intake/guard";
import { normalizeUrl } from "../intake/repo";
import { newToken } from "../intake/tokens";
import type { Result } from "./submissions";

const ok = (body: Record<string, unknown>): Result => ({
  status: 200,
  body: { ok: true, ...body },
});
const bad = (error: string): Result => ({ status: 400, body: { error } });
const notFound = (): Result => ({ status: 404, body: { error: "Not found" } });
const conflict = (error: string): Result => ({ status: 409, body: { error } });

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

/** Submission states that still move through the pipeline (a duplicate promote would be a dupe). */
const OPEN_SUBMISSION = ["queued", "evaluating", "evaluated", "approving"] as const;

export async function loadWatchlistRow(
  id: number
): Promise<{ id: number; name: string; url: string } | null> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql: "SELECT id, name, url FROM watchlist WHERE id = ?",
    args: [id],
  });
  return rows.length
    ? { id: Number(rows[0].id), name: String(rows[0].name), url: String(rows[0].url) }
    : null;
}

/** accept / dismiss: `new -> accepted|dismissed` with CAS on the status; the loser gets a 409. */
export async function reviewEvidence(
  watchlistId: number,
  evidenceId: number,
  decision: "accept" | "dismiss",
  actor: string
): Promise<Result> {
  const to = decision === "accept" ? "accepted" : "dismissed";
  const db = await getDb();
  const found = await db.execute({
    sql: "SELECT status FROM watchlist_evidence WHERE id = ? AND watchlist_id = ?",
    args: [evidenceId, watchlistId],
  });
  if (!found.rows.length) return notFound();
  const ts = now();
  const results = await db.batch(
    [
      {
        sql: "UPDATE watchlist_evidence SET status = ? WHERE id = ? AND watchlist_id = ? AND status = 'new'",
        args: [to, evidenceId, watchlistId],
      },
      {
        sql:
          "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)" +
          " SELECT ?, ?, 'watchlist_evidence', ?, ?, ? WHERE changes() > 0",
        args: [
          actor,
          `watchlist.evidence.${decision}`,
          evidenceId,
          JSON.stringify({ from: "new", to, watchlist_id: watchlistId }),
          ts,
        ],
      },
    ],
    "write"
  );
  if (results[0].rowsAffected === 0) return conflict("Evidence was already reviewed");
  return ok({ status: to });
}

/**
 * Queue a prefilled submission (its own one-URL batch, source `form`, no ip hash) for the
 * watchlist URL and dispatch the evaluation. The row stays on the watchlist: the approve job
 * removes it in the same atomic batch as the approval. One statement chain inside one batch:
 * nothing is inserted (and no audit row written) when an open submission for the URL exists.
 */
export async function promote(row: { id: number; url: string }, actor: string): Promise<Result> {
  const checked = checkPublicUrl(row.url);
  if (!checked.ok) return bad(`Watchlist URL cannot be evaluated: ${checked.reason}`);
  const url = normalizeUrl(checked.url);
  const token = newToken();
  const ts = now();
  const marks = OPEN_SUBMISSION.map(() => "?").join(", ");
  const noOpen = `NOT EXISTS (SELECT 1 FROM submissions WHERE url = ? AND status IN (${marks}))`;
  const db = await getDb();
  const results = await db.batch(
    [
      {
        sql:
          "INSERT INTO submission_batches (token, notes, source, ip_hash, created_at)" +
          ` SELECT ?, ?, 'form', NULL, ? WHERE ${noOpen}`,
        args: [token, `Promoted from the watchlist by ${actor}`, ts, url, ...OPEN_SUBMISSION],
      },
      {
        sql:
          "INSERT INTO submissions (url, batch_id, status, status_changed_at, evaluated_at)" +
          " SELECT ?, (SELECT id FROM submission_batches WHERE token = ?), 'queued', ?, ?" +
          " WHERE EXISTS (SELECT 1 FROM submission_batches WHERE token = ?)",
        args: [url, token, ts, ts, token],
      },
      {
        sql:
          "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)" +
          " SELECT ?, 'watchlist.promote', 'watchlist', ?, ?, ? WHERE changes() > 0",
        args: [actor, row.id, JSON.stringify({ url, batch_token: token }), ts],
      },
    ],
    "write"
  );
  if (results[1].rowsAffected === 0) {
    return conflict("A submission for this URL is already in progress");
  }
  const { rows } = await db.execute({
    sql:
      "SELECT s.id AS id, s.batch_id AS batch_id FROM submissions s" +
      " JOIN submission_batches b ON b.id = s.batch_id WHERE b.token = ?",
    args: [token],
  });
  const batchId = Number(rows[0].batch_id);
  const dispatched = await dispatch("evaluate-submission", { batch_id: batchId });
  return ok({ submissionId: Number(rows[0].id), batchId, dispatched });
}

export interface EvidenceItem {
  id: number;
  evidenceUrl: string | null;
  note: string;
  createdAt: string;
}
export interface QueueGroup {
  id: number;
  name: string;
  url: string;
  items: EvidenceItem[];
}

export const QUEUE_LIMIT = 200;

/** Unreviewed evidence grouped by watchlist row, newest first; at most `limit` items in total. */
export async function loadEvidenceQueue(limit = QUEUE_LIMIT): Promise<QueueGroup[]> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT e.id AS id, e.watchlist_id AS wid, e.evidence_url AS evidence_url, e.note AS note," +
      " e.created_at AS created_at, w.name AS name, w.url AS url FROM watchlist_evidence e" +
      " JOIN watchlist w ON w.id = e.watchlist_id WHERE e.status = 'new'" +
      " ORDER BY e.created_at DESC, e.id DESC LIMIT ?",
    args: [limit],
  });
  const groups = new Map<number, QueueGroup>();
  for (const r of rows) {
    const wid = Number(r.wid);
    let g = groups.get(wid);
    if (!g) {
      g = { id: wid, name: String(r.name), url: String(r.url), items: [] };
      groups.set(wid, g);
    }
    g.items.push({
      id: Number(r.id),
      evidenceUrl: r.evidence_url == null ? null : String(r.evidence_url),
      note: String(r.note),
      createdAt: String(r.created_at),
    });
  }
  return [...groups.values()]; // Map keeps first-seen order: the row with the newest evidence first
}

/** Watchlist rows without pending evidence, so "Promote" is reachable for every candidate. */
export async function loadWatchlistRows(): Promise<{ id: number; name: string; url: string }[]> {
  const db = await getDb();
  const { rows } = await db.execute("SELECT id, name, url FROM watchlist ORDER BY name LIMIT 500");
  return rows.map((r) => ({ id: Number(r.id), name: String(r.name), url: String(r.url) }));
}
