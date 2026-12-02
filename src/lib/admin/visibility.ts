/**
 * Unpublish / publish the cloud an approved submission created. A hidden cloud keeps its row,
 * tags and profile, but every public view (site, /clouds.json, /llms*.txt, README.md) leaves it
 * out; duplicate checks still see it. One batch: the flag flip plus its audit row.
 */
import { getDb } from "../db";
import { invalidate } from "../data/cache";
import { dispatch } from "../intake/dispatch";
import type { Result } from "./submissions";

const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

export async function setCloudHidden(
  submissionId: number,
  hidden: boolean,
  actor: string
): Promise<Result> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT s.status AS status, c.id AS cloud_id, c.slug AS slug, c.hidden AS hidden" +
      " FROM submissions s LEFT JOIN clouds c ON c.id = s.cloud_id WHERE s.id = ?",
    args: [submissionId],
  });
  if (!rows.length) return { status: 404, body: { error: "Not found" } };
  const r = rows[0];
  if (String(r.status) !== "approved") {
    return {
      status: 409,
      body: { error: `Submission is '${String(r.status)}'; only approved ones are listed` },
    };
  }
  if (r.cloud_id == null) {
    return { status: 409, body: { error: "The listed cloud no longer exists" } };
  }
  const cloudId = Number(r.cloud_id);
  const want = hidden ? 1 : 0;
  if (Number(r.hidden) === want) return { status: 200, body: { ok: true, hidden, changed: false } };

  const ts = nowIso();
  const results = await db.batch(
    [
      {
        sql: "UPDATE clouds SET hidden = ?, updated_at = ? WHERE id = ? AND hidden != ?",
        args: [want, ts, cloudId, want],
      },
      {
        sql:
          "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)" +
          " SELECT ?, ?, 'cloud', ?, ?, ? WHERE changes() > 0",
        args: [
          actor,
          hidden ? "cloud.unpublish" : "cloud.publish",
          cloudId,
          JSON.stringify({ slug: String(r.slug), submission: submissionId }),
          ts,
        ],
      },
    ],
    "write"
  );
  const changed = results[0].rowsAffected > 0;
  if (!changed) return { status: 200, body: { ok: true, hidden, changed: false } };
  // This instance shows the change at once; others within the cache TTL (60 s).
  invalidate("clouds");
  const dispatched = await dispatch("data-changed", {});
  return { status: 200, body: { ok: true, hidden, changed: true, dispatched } };
}
