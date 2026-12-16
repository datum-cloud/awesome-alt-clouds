/**
 * Re-dispatch for stuck intake rows (the admin counterpart of scripts/sweep.py, which only
 * runs in production). Mirrors the sweep's rules and payload shapes. A row that is simply
 * `queued` / `approving` is re-sent as is (the jobs start with a compare-and-set, so a double
 * dispatch does no work twice). A row stuck in `evaluating` for more than the sweep's
 * threshold belongs to a crashed job: the sweep moves it back to `queued` first, and so does
 * this (CAS + audit via `transition`), otherwise the job would skip it.
 */
import { getDb } from "../db";
import { dispatch } from "../intake/dispatch";
import { intakeRunnerMode } from "../intake/mode";
import { transition, type Table } from "../intake/repo";
import type { Result } from "./submissions";

/** Same thresholds as scripts/sweep.py (STALE_MINUTES, EVALUATING_STALE_MINUTES). */
export const EVALUATING_STALE_MINUTES = 30;

const TARGET: Record<Table, string> = {
  submissions: "submission",
  graduation_requests: "graduation",
};

export type Redispatchable = { status: string; statusChangedAt: string | null };

/** Whether the row is in a state the Re-dispatch button applies to. */
export function canRedispatch(row: Redispatchable, nowMs = Date.now()): boolean {
  if (row.status === "queued" || row.status === "approving") return true;
  if (row.status !== "evaluating") return false;
  const changed = row.statusChangedAt ? Date.parse(row.statusChangedAt) : NaN;
  return Number.isNaN(changed) || nowMs - changed > EVALUATING_STALE_MINUTES * 60_000;
}

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

export async function redispatch(table: Table, id: number, actor: string): Promise<Result> {
  if (intakeRunnerMode() === "server") {
    return {
      status: 409,
      body: {
        error:
          "Nothing to re-dispatch: the server runs intake (INTAKE_RUNNER=server); use Evaluate",
      },
    };
  }
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      table === "submissions"
        ? "SELECT status, status_changed_at, batch_id FROM submissions WHERE id = ?"
        : "SELECT status, status_changed_at, NULL AS batch_id FROM graduation_requests WHERE id = ?",
    args: [id],
  });
  if (!rows.length) return { status: 404, body: { error: "Not found" } };
  const row = {
    status: String(rows[0].status),
    statusChangedAt: rows[0].status_changed_at == null ? null : String(rows[0].status_changed_at),
  };
  const batchId = rows[0].batch_id == null ? null : Number(rows[0].batch_id);
  if (!canRedispatch(row)) {
    return {
      status: 409,
      body: { error: `Row is '${row.status}'; nothing to re-dispatch` },
    };
  }

  const prefix = TARGET[table];
  if (row.status === "evaluating") {
    const won = await transition(table, id, "evaluating", "queued", {
      actor,
      action: `${prefix}.redispatch.requeue`,
    });
    if (!won) return { status: 409, body: { error: "Row was already changed by someone else" } };
  }

  const approving = row.status === "approving";
  const event =
    table === "submissions"
      ? approving
        ? "approve-submission"
        : "evaluate-submission"
      : approving
        ? "approve-graduation"
        : "evaluate-graduation";
  const payload: Record<string, number> =
    table === "submissions" && !approving
      ? batchId === null
        ? { submission_id: id }
        : { batch_id: batchId }
      : { id };

  // Plain audit insert: this action never changes the row's status itself.
  await db.execute({
    sql: "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [actor, `${prefix}.redispatch`, prefix, id, JSON.stringify({ event, ...payload }), now()],
  });
  const dispatched = await dispatch(event, payload);
  return { status: 200, body: { ok: true, event, dispatched } };
}
