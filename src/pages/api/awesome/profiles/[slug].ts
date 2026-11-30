import type { APIRoute } from "astro";
import { requireAdmin } from "../../../../lib/admin/guard";
import { invalidate } from "../../../../lib/data/cache";
import { getDb } from "../../../../lib/db";
import { TooLarge, readCappedText } from "../../../../lib/intake/body";

export const prerender = false;

const MAX_BODY_BYTES = 4 * 1024;
const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const STATUSES = ["draft", "reviewed"] as const;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

/**
 * POST { status: "draft" | "reviewed" }. Writes `profiles.status` + `updated_at` and one audit
 * row in a single batch. An unchanged status is a 200 no-op (`changed: false`: no write, no
 * audit row), so a double click or a retry is harmless. Does not dispatch: profiles are not
 * part of README.md / WATCHLIST.md.
 */
export const POST: APIRoute = async ({ request, params }) => {
  const admin = requireAdmin({ request });
  if (admin instanceof Response) return admin;

  const slug = params.slug ?? "";
  if (!SLUG.test(slug)) return json(404, { error: "Not found" });

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readCappedText(request, MAX_BODY_BYTES));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json(400, { error: "Invalid body" });
    }
    body = parsed as Record<string, unknown>;
  } catch (e) {
    if (e instanceof TooLarge) return json(413, { error: "Request too large" });
    return json(400, { error: "Invalid JSON" });
  }
  const status = body.status;
  if (typeof status !== "string" || !(STATUSES as readonly string[]).includes(status)) {
    return json(400, { error: "status must be draft or reviewed", field: "status" });
  }

  try {
    const db = await getDb();
    const { rows } = await db.execute({
      sql: "SELECT p.cloud_id AS cloud_id, p.status AS status FROM profiles p JOIN clouds c ON c.id = p.cloud_id WHERE c.slug = ?",
      args: [slug],
    });
    if (!rows.length) return json(404, { error: "Not found" });
    const cloudId = Number(rows[0].cloud_id);
    const from = String(rows[0].status);
    if (from === status) return json(200, { ok: true, status, changed: false });

    const ts = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const results = await db.batch(
      [
        {
          sql: "UPDATE profiles SET status = ?, updated_at = ? WHERE cloud_id = ? AND status != ?",
          args: [status, ts, cloudId, status],
        },
        {
          sql:
            "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)" +
            " SELECT ?, 'profile.status', 'profile', ?, ?, ? WHERE changes() > 0",
          args: [admin.login, cloudId, JSON.stringify({ slug, from, to: status }), ts],
        },
      ],
      "write"
    );
    // The in-process cache of every profile (it also feeds the publish gate and the lists).
    // Other instances catch up when their entry expires (CACHE_TTL_MS, 60 s).
    invalidate("profiles");
    return json(200, { ok: true, status, changed: results[0].rowsAffected > 0 });
  } catch (e) {
    console.error("POST /api/awesome/profiles failed", e instanceof Error ? e.message : "unknown");
    return json(500, { error: "Something went wrong, try again later" });
  }
};
