/**
 * Graduate a cloud inside the admin request (INTAKE_RUNNER=server), ported from
 * scripts/approve_graduation.py: evaluated -> approving (CAS, stores the chosen category), then
 * ONE batch of approving -> approved plus the narrow cloud update (`graduateCloudStmts`, every
 * write behind the CAS guard), then `data-changed` best effort. Any validation or database
 * error returns the row to `evaluated` with `last_error`.
 */
import type { GraduationRow } from "../../admin/graduations";
import type { Result } from "../../admin/submissions";
import { getDb } from "../../db";
import { CATEGORIES, isValidTag, tagFamily } from "../../taxonomy";
import { dispatch } from "../dispatch";
import { transition } from "../repo";
import { graduateCloudStmts } from "./cloud-stmts";

const MAX_ERROR = 500;
const WORKLOAD = "Workload Clouds";

const bad = (error: string, field: string): Result => ({ status: 400, body: { error, field } });
const conflict = (error: string): Result => ({ status: 409, body: { error } });
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, MAX_ERROR);

/** The suggested tags for the target category; never replaces curated tags with nothing. */
export function finalTags(suggested: unknown, category: string, existing: string[]): string[] {
  const raw = suggested ?? [];
  if (!Array.isArray(raw) || raw.some((t) => typeof t !== "string"))
    throw new Error("suggested tags must be a list of text");
  const invalid = (raw as string[]).filter((t) => !isValidTag(t));
  if (invalid.length) throw new Error(`invalid tags: ${invalid.join(", ")}`);
  let tags = [...new Set(raw as string[])];
  if (category !== WORKLOAD) tags = tags.filter((t) => !tagFamily(t));
  if (!tags.length) tags = existing.filter((t) => category === WORKLOAD || !tagFamily(t));
  return tags;
}

async function backToEvaluated(id: number, actor: string, error: string): Promise<void> {
  try {
    await transition("graduation_requests", id, "approving", "evaluated", {
      actor,
      action: "graduation.approve_failed",
      fields: { last_error: error },
    });
  } catch (e) {
    console.error(`could not return graduation ${id} to evaluated:`, message(e));
  }
}

export async function approveGraduation(
  row: GraduationRow,
  actor: string,
  rawCategory: unknown
): Promise<Result> {
  let category: string | null;
  if (rawCategory === undefined || rawCategory === null) {
    category = row.targetCategory ?? row.cloudCategory;
  } else if (
    typeof rawCategory === "string" &&
    (CATEGORIES as readonly string[]).includes(rawCategory)
  ) {
    category = rawCategory;
  } else {
    return bad(`category must be one of: ${CATEGORIES.join(", ")}`, "category");
  }
  if (category === null || !(CATEGORIES as readonly string[]).includes(category))
    return bad("Choose a category", "category");
  if (row.score !== 2 && row.score !== 3)
    return bad("Only a request that scores 2 or 3 of 3 can be approved", "score");
  if (row.status !== "evaluated") return conflict(`Request is '${row.status}', not 'evaluated'`);
  if (!row.cloudUnverified)
    return conflict("The listing is no longer flagged Emerging & Unverified");

  const claimed = await transition("graduation_requests", row.id, "evaluated", "approving", {
    actor,
    action: "graduation.approve",
    fields: { target_category: category, last_error: null },
  });
  if (!claimed) return conflict("Request was already changed by someone else");

  const score = row.score;
  let won: boolean;
  try {
    const db = await getDb();
    const { rows } = await db.execute({
      sql: "SELECT suggested FROM graduation_requests WHERE id = ?",
      args: [row.id],
    });
    const suggested = JSON.parse(String(rows[0]?.suggested ?? "{}")) as unknown;
    if (!suggested || typeof suggested !== "object" || Array.isArray(suggested))
      throw new Error("suggested is not a JSON object");
    const existing = (
      await db.execute({
        sql: "SELECT tag FROM cloud_tags WHERE cloud_id = ? ORDER BY position",
        args: [row.cloudId],
      })
    ).rows.map((r) => String(r.tag));
    const tags = finalTags((suggested as { tags?: unknown }).tags, category, existing);
    const cat = category;
    won = await transition("graduation_requests", row.id, "approving", "approved", {
      actor,
      action: "graduation.approved",
      fields: { target_category: cat, last_error: null },
      extra: (guard) => graduateCloudStmts(row.cloudId, { score, category: cat, tags }, guard),
    });
  } catch (e) {
    const db = await getDb();
    const { rows } = await db.execute({
      sql: "SELECT status FROM graduation_requests WHERE id = ?",
      args: [row.id],
    });
    if (rows.length && String(rows[0].status) === "approved")
      return conflict("Request was already approved");
    const reason = /NOT NULL/i.test(message(e))
      ? "The listing was graduated or removed meanwhile; nothing changed"
      : message(e);
    await backToEvaluated(row.id, actor, reason);
    return conflict(`Not approved: ${reason}`);
  }
  if (!won) return conflict("Request was changed by someone else while it was being approved");

  let dispatched: boolean;
  try {
    dispatched = await dispatch("data-changed", {});
  } catch {
    dispatched = false;
  }
  return { status: 200, body: { ok: true, status: "approved", category, dispatched } };
}
