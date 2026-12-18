/**
 * Delete a cloud permanently (admin "Delete cloud" on /admin/profiles/<slug>/edit): the cloud
 * row, its tags, its profile and provider updates, and its closed graduation requests. It
 * disappears from /list/, its detail page, /clouds.json, /llms*.txt and (after `data-changed`)
 * README.md. The submission that approved it keeps its history; only its `cloud_id` link is
 * cleared. Unlike Unpublish (`clouds.hidden`), nothing is left behind, so the duplicate checks
 * no longer see it and the provider can be submitted again.
 *
 * Refused (409) while the cloud has an open graduation request: deleting it would cut the
 * running job off. The maintainer must type the slug (`confirm`) as a guard against misclicks.
 *
 * One batch, compare-and-set first: the `cloud.delete` audit row is only written while the cloud
 * still has the `updated_at` the page showed and no open graduation request, and every DELETE
 * is guarded by that audit row, so a lost race deletes nothing. The payload keeps the whole
 * cloud (row, tags, profile, updates, graduation requests), so a mistake can be put back by hand.
 */
import { randomUUID } from "node:crypto";
import { invalidate } from "../data/cache";
import { getDb } from "../db";
import { dispatch } from "../intake/dispatch";
import { TRANSITIONS } from "../intake/status";

/** Graduation statuses with a way forward: a job may still act on the cloud. */
const OPEN = Object.entries(TRANSITIONS)
  .filter(([, next]) => next.length > 0)
  .map(([s]) => s);
const OPEN_SQL = OPEN.map((s) => `'${s}'`).join(", ");

export type DeleteCloudResult =
  | { status: 200; body: { ok: true; slug: string; dispatched: boolean } }
  | { status: 400 | 404 | 409; body: { error: string; field?: string } };

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

export async function deleteCloud(
  slug: string,
  body: Record<string, unknown>,
  actor: string
): Promise<DeleteCloudResult> {
  if (body.confirm !== slug) {
    return { status: 400, body: { error: `Type the slug '${slug}' to confirm`, field: "confirm" } };
  }
  const expected = body.cloudUpdatedAt;
  if (typeof expected !== "string" || !expected) {
    return { status: 400, body: { error: "cloudUpdatedAt is required", field: "cloudUpdatedAt" } };
  }
  const db = await getDb();
  const { rows } = await db.execute({ sql: "SELECT * FROM clouds WHERE slug = ?", args: [slug] });
  if (!rows.length) return { status: 404, body: { error: "Not found" } };
  const cloud = rows[0];
  const id = Number(cloud.id);
  const stale = {
    status: 409 as const,
    body: { error: "This cloud changed meanwhile, reload and try again" },
  };
  if (String(cloud.updated_at) !== expected) return stale;

  const [tags, profile, updates, graduations] = await Promise.all([
    db.execute({
      sql: "SELECT tag FROM cloud_tags WHERE cloud_id = ? ORDER BY position",
      args: [id],
    }),
    db.execute({ sql: "SELECT * FROM profiles WHERE cloud_id = ?", args: [id] }),
    db.execute({ sql: "SELECT * FROM profile_updates WHERE cloud_id = ? ORDER BY id", args: [id] }),
    db.execute({
      sql: "SELECT * FROM graduation_requests WHERE cloud_id = ? ORDER BY id",
      args: [id],
    }),
  ]);
  if (graduations.rows.some((g) => OPEN.includes(String(g.status)))) {
    return {
      status: 409,
      body: { error: "This cloud has an open graduation request; finish or reject it first" },
    };
  }

  const payload = JSON.stringify({
    slug,
    nonce: randomUUID().replaceAll("-", ""),
    previous: {
      cloud: { ...cloud },
      tags: tags.rows.map((t) => String(t.tag)),
      profile: profile.rows[0] ? { ...profile.rows[0] } : null,
      updates: updates.rows.map((u) => ({ ...u })),
      graduations: graduations.rows.map((g) => ({ ...g })),
    },
  });
  const guard = "EXISTS (SELECT 1 FROM audit_log WHERE payload = ?)";
  await db.batch(
    [
      {
        sql:
          "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)" +
          " SELECT ?, 'cloud.delete', 'cloud', ?, ?, ?" +
          " WHERE EXISTS (SELECT 1 FROM clouds WHERE id = ? AND updated_at = ?)" +
          ` AND NOT EXISTS (SELECT 1 FROM graduation_requests WHERE cloud_id = ? AND status IN (${OPEN_SQL}))`,
        args: [actor, id, payload, now(), id, expected, id],
      },
      // Children first: the libSQL client does not enforce the ON DELETE clauses.
      {
        sql: `UPDATE submissions SET cloud_id = NULL WHERE cloud_id = ? AND ${guard}`,
        args: [id, payload],
      },
      {
        sql: `DELETE FROM graduation_requests WHERE cloud_id = ? AND ${guard}`,
        args: [id, payload],
      },
      { sql: `DELETE FROM profile_updates WHERE cloud_id = ? AND ${guard}`, args: [id, payload] },
      { sql: `DELETE FROM profiles WHERE cloud_id = ? AND ${guard}`, args: [id, payload] },
      { sql: `DELETE FROM cloud_tags WHERE cloud_id = ? AND ${guard}`, args: [id, payload] },
      { sql: `DELETE FROM clouds WHERE id = ? AND ${guard}`, args: [id, payload] },
    ],
    "write"
  );
  const won = await db.execute({
    sql: "SELECT 1 FROM audit_log WHERE target_type = 'cloud' AND target_id = ? AND payload = ?",
    args: [id, payload],
  });
  if (!won.rows.length) return stale;
  invalidate("clouds", "profiles");
  // README.md and WATCHLIST.md are rendered from the database: drop the entry there too.
  const dispatched = await dispatch("data-changed", {});
  return { status: 200, body: { ok: true, slug, dispatched } };
}
