/**
 * The Evaluate action (INTAKE_RUNNER=server): a maintainer click, or the in-process scheduler
 * (src/lib/intake/scheduler.ts, `evaluateDue`), runs the evaluation. Datum may freeze an idle
 * instance, so every evaluation carries its own deadline and a cut-off attempt is recovered once
 * stale.
 *
 * - Our own deadline (default 50 s, `INTAKE_EVALUATE_DEADLINE_SECONDS`) sits below the proxy's
 *   request timeout, so a slow evaluation ends as a visible `failed` row the maintainer can click
 *   again, instead of a proxy 504 that leaves the row stuck in `evaluating`.
 * - A daily cap (`INTAKE_DAILY_EVALUATION_CAP`, default 200) counts the evaluation-start audit rows
 *   of submissions and graduations
 *   since 00:00 UTC, so it holds across instances and restarts.
 * - An `evaluating` row older than 10 minutes belongs to an attempt that died; it is requeued
 *   (CAS + audit) before being evaluated again.
 */
import { getDb } from "../db";
import { evaluateGraduationRow } from "../intake/evaluate/evaluate-graduation";
import { evaluateSubmissionRow, type EvaluateRowDeps } from "../intake/evaluate/evaluate-row";
import { callClaude, type ClaudeRequest } from "../intake/evaluate/llm";
import { intakeRunnerMode, type RunnerMode } from "../intake/mode";
import { transition, type Table } from "../intake/repo";
import type { Result } from "./submissions";

export const EVALUATING_STALE_MINUTES = 10;
export const DEFAULT_DEADLINE_SECONDS = 50;
export const DEFAULT_DAILY_CAP = 200;
export const DEFAULT_BATCH_LIMIT = 3;
/** An `approving` row older than this belongs to an approve request that died. */
export const APPROVING_STALE_MINUTES = 5;

type Outcome = "evaluated" | "duplicate" | "failed" | "skipped";

const PREFIX: Record<Table, string> = {
  submissions: "submission",
  graduation_requests: "graduation",
};

const EVALUATORS: Record<Table, (id: number, deps: EvaluateRowDeps) => Promise<Outcome>> = {
  submissions: (id, deps) => evaluateSubmissionRow(id, deps),
  graduation_requests: (id, deps) => evaluateGraduationRow(id, deps),
};

const withSignal = (own: AbortSignal | null | undefined, cancel: AbortSignal) =>
  own ? AbortSignal.any([own, cancel]) : cancel;

/**
 * Evaluator deps whose every outbound request (page fetches, probes, Claude) is cancelled with
 * `cancel`, and which refuse to write a result once it fired.
 */
function cancellable(cancel: AbortSignal): EvaluateRowDeps {
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetch(input, { ...init, signal: withSignal(init?.signal, cancel) })) as typeof fetch;
  return {
    signal: cancel,
    fetchImpl,
    callClaude: (req: ClaudeRequest) =>
      callClaude({ ...req, signal: withSignal(req.signal, cancel) }),
  };
}

/** Rows with an evaluation running in THIS process (cross-instance races are settled by CAS). */
const inFlight = new Set<string>();

const conflict = (error: string): Result => ({ status: 409, body: { error } });

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number((raw ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export type EvaluateRow = { status: string; statusChangedAt: string | null };

function isStale(row: EvaluateRow, nowMs: number, minutes = EVALUATING_STALE_MINUTES): boolean {
  const changed = row.statusChangedAt ? Date.parse(row.statusChangedAt) : NaN;
  return Number.isNaN(changed) || nowMs - changed > minutes * 60_000;
}

/** Whether a detail page shows the Evaluate button for this row. */
export function showEvaluate(
  row: EvaluateRow,
  mode: RunnerMode = intakeRunnerMode(),
  nowMs = Date.now()
): boolean {
  if (mode !== "server") return false;
  return row.status === "queued" || (row.status === "evaluating" && isStale(row, nowMs));
}

/** Whether a detail page offers "Return to evaluated" for an approve that never finished. */
export function showRecover(
  row: EvaluateRow,
  mode: RunnerMode = intakeRunnerMode(),
  nowMs = Date.now()
): boolean {
  return (
    mode === "server" && row.status === "approving" && isStale(row, nowMs, APPROVING_STALE_MINUTES)
  );
}

/**
 * Server mode only: an `approving` row older than APPROVING_STALE_MINUTES was left by an approve
 * request that was cut off (restart, proxy timeout, frozen instance); nothing will finish it.
 * Return it to `evaluated` (CAS + audit) so the maintainer can approve again.
 */
export async function recoverApproving(table: Table, id: number, actor: string): Promise<Result> {
  if (intakeRunnerMode() !== "server") {
    return conflict("The approve job owns this row here (INTAKE_RUNNER=actions)");
  }
  const row = await loadRow(table, id);
  if (!row) return { status: 404, body: { error: "Not found" } };
  if (!showRecover(row, "server")) {
    return conflict(
      `Only a row stuck in 'approving' for more than ${APPROVING_STALE_MINUTES} minutes can be returned`
    );
  }
  const won = await transition(table, id, "approving", "evaluated", {
    actor,
    action: `${PREFIX[table]}.approve.recover`,
    fields: { last_error: "The approval did not finish (the request was cut off); approve again" },
  });
  if (!won) return conflict("Row was already changed by someone else");
  return { status: 200, body: { ok: true, status: "evaluated" } };
}

function dailyCap(override?: number): number {
  return override ?? positiveInt(process.env.INTAKE_DAILY_EVALUATION_CAP, DEFAULT_DAILY_CAP);
}

/** The 429 answer when today's evaluations reached the cap, else null. */
export async function dailyCapRefusal(
  nowMs = Date.now(),
  override?: number
): Promise<Result | null> {
  const cap = dailyCap(override);
  if ((await evaluationsToday(nowMs)) < cap) return null;
  return {
    status: 429,
    body: {
      error: `Daily evaluation cap reached (${cap}). Try again after 00:00 UTC or raise INTAKE_DAILY_EVALUATION_CAP.`,
    },
  };
}

async function evaluationsToday(nowMs: number): Promise<number> {
  const db = await getDb();
  const midnight = `${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00Z`;
  const { rows } = await db.execute({
    sql: "SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('evaluate.start', 'graduation.evaluate_start') AND created_at >= ?",
    args: [midnight],
  });
  return Number(rows[0].n);
}

async function loadRow(
  table: Table,
  id: number
): Promise<(EvaluateRow & { lastError: string | null }) | null> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql: `SELECT status, status_changed_at, last_error FROM ${table} WHERE id = ?`,
    args: [id],
  });
  if (!rows.length) return null;
  const r = rows[0];
  return {
    status: String(r.status),
    statusChangedAt: r.status_changed_at == null ? null : String(r.status_changed_at),
    lastError: r.last_error == null ? null : String(r.last_error),
  };
}

export interface EvaluateOptions {
  deadlineMs?: number;
  dailyCap?: number;
  now?: () => number;
}

export async function evaluateNow(
  table: Table,
  id: number,
  actor: string,
  opts: EvaluateOptions = {}
): Promise<Result> {
  if (intakeRunnerMode() !== "server") {
    return conflict("Evaluation runs in GitHub Actions here (INTAKE_RUNNER=actions)");
  }
  const evaluator = EVALUATORS[table];

  const key = `${table}:${id}`;
  if (inFlight.has(key)) return conflict("This row is already being evaluated");
  inFlight.add(key);
  let release = true;
  try {
    const nowMs = (opts.now ?? Date.now)();
    const row = await loadRow(table, id);
    if (!row) return { status: 404, body: { error: "Not found" } };

    if (row.status === "evaluating") {
      if (!isStale(row, nowMs)) return conflict("This row is already being evaluated");
    } else if (row.status !== "queued") {
      return conflict(`Row is '${row.status}'; only queued rows can be evaluated`);
    }

    const refusal = await dailyCapRefusal(nowMs, opts.dailyCap);
    if (refusal) return refusal;

    if (row.status === "evaluating") {
      const won = await transition(table, id, "evaluating", "queued", {
        actor,
        action: `${PREFIX[table]}.evaluate.requeue`,
      });
      if (!won) return conflict("Row was already changed by someone else");
    }

    const deadlineMs =
      opts.deadlineMs ??
      positiveInt(process.env.INTAKE_EVALUATE_DEADLINE_SECONDS, DEFAULT_DEADLINE_SECONDS) * 1000;
    const cancel = new AbortController();
    const work = evaluator(id, cancellable(cancel.signal));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), deadlineMs);
    });
    let outcome: Outcome | "timeout";
    try {
      outcome = await Promise.race([work, timedOut]);
    } catch {
      outcome = "failed"; // the evaluator records its own failure; never echo its message
    } finally {
      clearTimeout(timer);
    }

    if (outcome === "timeout") {
      // Keep the lock until the abandoned attempt settles, so a re-click on this instance cannot
      // start a second evaluation of the same row while the first is still writing.
      release = false;
      cancel.abort(); // stop its fetches and model calls; it can no longer write a result
      void work.catch(() => undefined).finally(() => inFlight.delete(key));
      const seconds = Math.round(deadlineMs / 1000);
      await transition(table, id, "evaluating", "failed", {
        actor: "evaluate",
        action: "evaluate.timeout",
        fields: {
          last_error: `Evaluation did not finish within ${seconds} s; click Evaluate to try again`,
        },
      });
      return {
        status: 504,
        body: { error: `Evaluation did not finish within ${seconds} s; the row is now failed` },
      };
    }
    if (outcome === "skipped") return conflict("Row was already changed by someone else");

    const after = await loadRow(table, id);
    return {
      status: 200,
      body: { ok: true, status: after?.status ?? outcome, lastError: after?.lastError ?? null },
    };
  } finally {
    if (release) inFlight.delete(key);
  }
}

/** Evaluate the oldest queued rows of a table, in parallel so the whole click fits one deadline. */
export async function evaluateAllQueued(
  table: Table,
  actor: string,
  opts: { limit?: number } = {}
): Promise<Result> {
  if (intakeRunnerMode() !== "server") {
    return conflict("Evaluation runs in GitHub Actions here (INTAKE_RUNNER=actions)");
  }
  const limit = opts.limit ?? DEFAULT_BATCH_LIMIT;
  const db = await getDb();
  const { rows } = await db.execute({
    sql: `SELECT id FROM ${table} WHERE status = 'queued' ORDER BY id ASC LIMIT ?`,
    args: [limit],
  });
  return evaluateIds(
    table,
    rows.map((r) => Number(r.id)),
    actor
  );
}

/**
 * The background scheduler's pick (src/lib/intake/scheduler.ts): the oldest queued rows plus
 * `evaluating` rows whose attempt died (older than EVALUATING_STALE_MINUTES, e.g. the instance
 * was frozen or restarted mid-evaluation). A live attempt is never touched.
 */
export async function evaluateDue(
  table: Table,
  actor: string,
  opts: { limit?: number; now?: () => number } = {}
): Promise<Result> {
  if (intakeRunnerMode() !== "server") {
    return conflict("Evaluation runs in GitHub Actions here (INTAKE_RUNNER=actions)");
  }
  const limit = opts.limit ?? DEFAULT_BATCH_LIMIT;
  const nowMs = (opts.now ?? Date.now)();
  const db = await getDb();
  const { rows } = await db.execute(
    `SELECT id, status, status_changed_at FROM ${table} WHERE status IN ('queued', 'evaluating') ORDER BY id ASC`
  );
  const ids = rows
    .filter(
      (r) =>
        r.status === "queued" ||
        isStale(
          {
            status: String(r.status),
            statusChangedAt: r.status_changed_at == null ? null : String(r.status_changed_at),
          },
          nowMs
        )
    )
    .slice(0, limit)
    .map((r) => Number(r.id));
  return evaluateIds(table, ids, actor);
}

async function evaluateIds(table: Table, ids: number[], actor: string): Promise<Result> {
  const results = await Promise.all(
    ids.map(async (id) => {
      const r = await evaluateNow(table, id, actor);
      return {
        id,
        httpStatus: r.status,
        status: (r.body as { status?: unknown }).status ?? null,
        error: (r.body as { error?: unknown }).error ?? null,
      };
    })
  );
  return { status: 200, body: { ok: true, results } };
}
