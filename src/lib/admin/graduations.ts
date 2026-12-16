/**
 * Admin actions on a graduation request (approve / reject / reevaluate): validation, state
 * transitions (CAS + audit in one batch via `transition`) and best-effort dispatch. The route
 * (src/pages/api/awesome/graduations/[id].ts) only parses the request and maps results to HTTP.
 * Same shape as ./submissions.ts.
 */
import { getDb } from "../db";
import { dispatch } from "../intake/dispatch";
import { intakeRunnerMode } from "../intake/mode";
import { transition } from "../intake/repo";
import { cleanFreeText } from "../readme-text";
import { CATEGORIES } from "../taxonomy";
import { approveGraduation } from "../intake/approve/approve-graduation";
import { dailyCapRefusal, evaluateNow } from "./evaluate";
import type { Result } from "./submissions";

const ok = (body: Record<string, unknown>): Result => ({
  status: 200,
  body: { ok: true, ...body },
});
const bad = (error: string, field?: string): Result => ({
  status: 400,
  body: field ? { error, field } : { error },
});
const conflict = (error: string): Result => ({ status: 409, body: { error } });

export interface GraduationRow {
  id: number;
  cloudId: number;
  status: string;
  score: number | null;
  targetCategory: string | null;
  cloudUnverified: boolean;
  cloudCategory: string | null;
}

export async function loadGraduation(id: number): Promise<GraduationRow | null> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT g.id AS id, g.cloud_id AS cloud_id, g.status AS status, g.score AS score," +
      " g.target_category AS target_category, c.unverified AS unverified, c.category AS category" +
      " FROM graduation_requests g LEFT JOIN clouds c ON c.id = g.cloud_id WHERE g.id = ?",
    args: [id],
  });
  if (!rows.length) return null;
  const r = rows[0];
  return {
    id: Number(r.id),
    cloudId: Number(r.cloud_id),
    status: String(r.status),
    score: r.score == null ? null : Number(r.score),
    targetCategory: r.target_category == null ? null : String(r.target_category),
    cloudUnverified: Number(r.unverified) === 1,
    cloudCategory: r.category == null ? null : String(r.category),
  };
}

/**
 * Approve: `evaluated -> approving` with the category the cloud will land in (the admin's
 * choice; the evaluator's suggestion when none is sent), then the approve job graduates it.
 * Needs a score of 2 or 3 and a cloud that is still Emerging & Unverified.
 */
export async function approve(
  row: GraduationRow,
  actor: string,
  rawCategory: unknown
): Promise<Result> {
  if (intakeRunnerMode() === "server") return approveGraduation(row, actor, rawCategory);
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
  if (category === null || !(CATEGORIES as readonly string[]).includes(category)) {
    return bad("Choose a category", "category");
  }
  if (row.score !== 2 && row.score !== 3) {
    return bad("Only a request that scores 2 or 3 of 3 can be approved", "score");
  }
  if (row.status !== "evaluated") {
    return conflict(`Request is '${row.status}', not 'evaluated'`);
  }
  if (!row.cloudUnverified) {
    return conflict("The listing is no longer flagged Emerging & Unverified");
  }
  const won = await transition("graduation_requests", row.id, "evaluated", "approving", {
    actor,
    action: "graduation.approve",
    fields: { target_category: category, last_error: null },
  });
  if (!won) return conflict("Request was already changed by someone else");
  const dispatched = await dispatch("approve-graduation", { id: row.id });
  return ok({ status: "approving", dispatched });
}

export async function reject(
  row: GraduationRow,
  actor: string,
  rawReason: unknown
): Promise<Result> {
  const reason = cleanFreeText("reason", rawReason);
  if (!reason.ok) return bad(reason.error, "reason");
  if (reason.value === null) return bad("A reason is required", "reason");
  if (row.status !== "evaluated") {
    return conflict(`Request is '${row.status}', not 'evaluated'`);
  }
  const won = await transition("graduation_requests", row.id, "evaluated", "rejected", {
    actor,
    action: "graduation.reject",
    fields: { reject_reason: reason.value },
  });
  if (!won) return conflict("Request was already changed by someone else");
  return ok({ status: "rejected" });
}

export async function reevaluate(row: GraduationRow, actor: string): Promise<Result> {
  if (row.status !== "evaluated" && row.status !== "failed") {
    return conflict(
      `Request is '${row.status}'; only evaluated or failed requests can be re-evaluated`
    );
  }
  if (intakeRunnerMode() === "server") {
    // Refuse before the row leaves `evaluated`: a requeued row cannot be approved.
    const refusal = await dailyCapRefusal();
    if (refusal) return refusal;
  }
  const won = await transition("graduation_requests", row.id, row.status, "queued", {
    actor,
    action: "graduation.reevaluate",
    fields: { last_error: null },
  });
  if (!won) return conflict("Request was already changed by someone else");
  if (intakeRunnerMode() === "server") return evaluateNow("graduation_requests", row.id, actor);
  const dispatched = await dispatch("evaluate-graduation", { id: row.id });
  return ok({ status: "queued", dispatched });
}
