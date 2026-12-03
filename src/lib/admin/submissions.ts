/**
 * Admin actions on a submission (approve / reject / watchlist / reevaluate): validation,
 * state transitions (CAS + audit in one batch via `transition`) and best-effort dispatch.
 * The route (src/pages/api/awesome/submissions/[id].ts) only parses the request and maps
 * results to HTTP.
 */
import { getDb } from "../db";
import { approveSubmission } from "../intake/approve/approve-job";
import { dispatch } from "../intake/dispatch";
import { intakeRunnerMode } from "../intake/mode";
import { transition } from "../intake/repo";
import { dailyCapRefusal, evaluateNow } from "./evaluate";
import { cleanReadmeText, cleanReadmeUrl } from "../readme-text";
import { CATEGORIES, isValidTag, tagFamily } from "../taxonomy";

export type Result =
  | { status: 200; body: Record<string, unknown> }
  | { status: 400 | 404 | 409 | 429 | 504; body: { error: string; field?: string } };

const ok = (body: Record<string, unknown>): Result => ({
  status: 200,
  body: { ok: true, ...body },
});
const bad = (error: string, field?: string): Result => ({
  status: 400,
  body: field ? { error, field } : { error },
});
const conflict = (error: string): Result => ({ status: 409, body: { error } });

export const LIMITS = { name: 100, reason: 1000, watchNote: 300, tags: 12 };
const OVERRIDE_KEYS = ["name", "description", "category", "tags", "score", "url"] as const;

// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export interface SubmissionRow {
  id: number;
  url: string;
  name: string | null;
  score: number | null;
  category: string | null;
  /** The row's own `tags` column (phase-1 carried-over rows have these but `suggested='{}'`). */
  tags: unknown[];
  status: string;
  criteria: unknown;
  suggested: Record<string, unknown>;
  overrides: Record<string, unknown>;
}

function parseJson(raw: unknown, fallback: unknown): unknown {
  try {
    return JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}
const asObject = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export async function loadSubmission(id: number): Promise<SubmissionRow | null> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql: "SELECT id, url, name, score, category, tags, status, criteria, suggested, overrides FROM submissions WHERE id = ?",
    args: [id],
  });
  if (!rows.length) return null;
  const r = rows[0];
  return {
    id: Number(r.id),
    url: String(r.url),
    name: r.name == null ? null : String(r.name),
    score: r.score == null ? null : Number(r.score),
    category: r.category == null ? null : String(r.category),
    tags: Array.isArray(parseJson(r.tags, [])) ? (parseJson(r.tags, []) as unknown[]) : [],
    status: String(r.status),
    criteria: parseJson(r.criteria, {}),
    suggested: asObject(parseJson(r.suggested, {})),
    overrides: asObject(parseJson(r.overrides, {})),
  };
}

type Checked<T> = { ok: true; value: T } | { ok: false; error: string; field: string };
const fail = (field: string, error: string) => ({ ok: false as const, error, field });

function text(field: "name" | "description", v: unknown): Checked<string> {
  const r = cleanReadmeText(field, v);
  return r.ok ? r : fail(field, r.error);
}

/**
 * Validate the admin's `overrides` (only known keys) against the effective submission values and
 * return the FULLY RESOLVED effective values (name, description, url, category, tags, score):
 * override, else the evaluator's suggestion, else the stored row column. The approve job gets
 * exactly what was validated here (the admin form only sends changed fields, and phase-1 rows
 * have `suggested = '{}'`).
 */
export function validateOverrides(
  raw: unknown,
  row: Pick<SubmissionRow, "score" | "category" | "suggested" | "name" | "url"> &
    Partial<Pick<SubmissionRow, "tags">>
): Checked<Record<string, unknown>> {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw))
    return fail("overrides", "overrides must be an object");
  const input = raw as Record<string, unknown>;
  const unknown = Object.keys(input).filter(
    (k) => !(OVERRIDE_KEYS as readonly string[]).includes(k)
  );
  if (unknown.length) return fail("overrides", `Unknown override: ${unknown.join(", ")}`);

  const out: Record<string, unknown> = {};
  for (const key of ["name", "description"] as const) {
    if (key in input) {
      const c = text(key, input[key]);
      if (!c.ok) return c;
      out[key] = c.value;
    }
  }
  if ("category" in input) {
    if (
      typeof input.category !== "string" ||
      !(CATEGORIES as readonly string[]).includes(input.category)
    ) {
      return fail("category", `category must be one of: ${CATEGORIES.join(", ")}`);
    }
    out.category = input.category;
  }
  if ("score" in input) {
    if (input.score !== 2 && input.score !== 3) return fail("score", "score must be 2 or 3");
    out.score = input.score;
  }
  if ("url" in input) {
    const check = cleanReadmeUrl(input.url);
    if (!check.ok) return fail("url", check.error);
    out.url = check.value;
  }
  if ("tags" in input) {
    const tags = input.tags;
    if (
      !Array.isArray(tags) ||
      tags.length > LIMITS.tags ||
      tags.some((t) => typeof t !== "string")
    ) {
      return fail("tags", `tags must be a list of at most ${LIMITS.tags} tag names`);
    }
    if (new Set(tags).size !== tags.length) return fail("tags", "tags must be unique");
    const invalid = (tags as string[]).filter((t) => !isValidTag(t));
    if (invalid.length) return fail("tags", `Invalid tags: ${invalid.join(", ")}`);
    out.tags = tags;
  }

  // Effective values: override, else the evaluator's suggestion, else the stored row.
  const eff = (k: string): unknown => out[k] ?? row.suggested[k];
  const score = (out.score as number | undefined) ?? row.score;
  if (score !== 2 && score !== 3)
    return fail("score", "Only a score of 2 or 3 can be approved (override it to 2 or 3)");
  const name = text("name", eff("name") ?? row.name);
  if (!name.ok) return name;
  const description = text("description", eff("description"));
  if (!description.ok) return description;
  const url = cleanReadmeUrl(out.url ?? row.url);
  if (!url.ok) return fail("url", url.error);
  const category = eff("category") ?? row.category;
  if (typeof category !== "string" || !(CATEGORIES as readonly string[]).includes(category)) {
    return fail("category", "Choose a category");
  }
  const tags = (out.tags ?? row.suggested.tags ?? row.tags ?? []) as unknown;
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string" || !isValidTag(t)))
    return fail("tags", "tags must be a list of valid tag names");
  if (Array.isArray(tags) && category !== "Workload Clouds") {
    const workload = tags.filter((t) => typeof t === "string" && tagFamily(t));
    if (workload.length)
      return fail("tags", `Workload tags only apply to Workload Clouds: ${workload.join(", ")}`);
  }
  return {
    ok: true,
    value: {
      name: name.value,
      description: description.value,
      url: url.value,
      category,
      tags,
      score,
    },
  };
}

const today = () => new Date().toISOString().slice(0, 10);

/** Whether the submissions list may offer a one-click Approve (the suggested values, no edits). */
export function quickApprovable(r: { status: string; score: number | null }): boolean {
  return r.status === "evaluated" && (r.score === 2 || r.score === 3);
}

/** A 1/3 candidate can go on the watchlist in one click (default reason from the failed criteria). */
export function quickWatchlistable(r: { status: string; score: number | null }): boolean {
  return r.status === "evaluated" && r.score === 1;
}

export async function approve(
  row: SubmissionRow,
  actor: string,
  rawOverrides: unknown
): Promise<Result> {
  if (intakeRunnerMode() === "server") return approveSubmission(row, actor, rawOverrides);
  if (row.status !== "evaluated") return conflict(`Submission is '${row.status}', not 'evaluated'`);
  const checked = validateOverrides(rawOverrides, row);
  if (!checked.ok) return bad(checked.error, checked.field);
  const won = await transition("submissions", row.id, "evaluated", "approving", {
    actor,
    action: "submission.approve",
    fields: { overrides: checked.value, last_error: null },
  });
  if (!won) return conflict("Submission was already changed by someone else");
  const dispatched = await dispatch("approve-submission", { id: row.id });
  return ok({ status: "approving", dispatched });
}

export async function reject(
  row: SubmissionRow,
  actor: string,
  rawReason: unknown
): Promise<Result> {
  if (typeof rawReason !== "string" || !rawReason.trim())
    return bad("A reason is required", "reason");
  const reason = rawReason.trim();
  if (reason.length > LIMITS.reason)
    return bad(`reason must be at most ${LIMITS.reason} characters`, "reason");
  if (CONTROL_EXCEPT_NEWLINE.test(reason))
    return bad("reason must not contain control characters", "reason");
  if (row.status !== "evaluated") return conflict(`Submission is '${row.status}', not 'evaluated'`);
  const won = await transition("submissions", row.id, "evaluated", "rejected", {
    actor,
    action: "submission.reject",
    fields: { reject_reason: reason, decision: "rejected", decided_at: today() },
  });
  if (!won) return conflict("Submission was already changed by someone else");
  return ok({ status: "rejected" });
}

const CRITERIA_LABELS: Record<string, string> = {
  pricing: "Transparent Public Pricing",
  self_service: "Usage-based Self-Service",
  sla: "Production Indicators",
};

function failedCriteria(criteria: unknown): string[] {
  if (Array.isArray(criteria)) {
    return criteria
      .filter((c) => c && typeof c === "object" && (c as { passed?: unknown }).passed === false)
      .map((c) => String((c as { name?: unknown }).name ?? "criterion"));
  }
  return Object.entries(asObject(criteria))
    .filter(([, v]) => v === false)
    .map(([k]) => CRITERIA_LABELS[k] ?? k);
}

/**
 * Watchlist cells are rendered into WATCHLIST.md: one line, no pipes (same as the old `_cell`),
 * and no `[ ] < >` (a markdown link or HTML in a cell would go live on `main`).
 */
const cell = (s: string, max: number) =>
  s
    .replace(/\|/g, "/")
    .replace(/[[\]<>]/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .slice(0, max);

function note(field: string, v: unknown): Checked<string | null> {
  if (v === undefined || v === null || v === "") return { ok: true, value: null };
  if (typeof v !== "string") return fail(field, `${field} must be text`);
  if (v.length > LIMITS.watchNote)
    return fail(field, `${field} must be at most ${LIMITS.watchNote} characters`);
  if (CONTROL_EXCEPT_NEWLINE.test(v))
    return fail(field, `${field} must not contain control characters`);
  return { ok: true, value: cell(v, LIMITS.watchNote) || null };
}

export async function watchlist(
  row: SubmissionRow,
  actor: string,
  input: { reason?: unknown; criteriaNeed?: unknown }
): Promise<Result> {
  if (row.score !== 1)
    return bad("Only candidates that meet exactly 1 of 3 criteria go on the watchlist", "score");
  const reason = note("reason", input.reason);
  if (!reason.ok) return bad(reason.error, reason.field);
  const need = note("criteriaNeed", input.criteriaNeed);
  if (!need.ok) return bad(need.error, need.field);
  if (row.status !== "evaluated") return conflict(`Submission is '${row.status}', not 'evaluated'`);

  const failed = failedCriteria(row.criteria);
  // The name is LLM output or a page <title>: it must pass the README-safe validator (else the
  // hostname is used), and the URL the README-safe URL rules, before reaching WATCHLIST.md.
  const url = cleanReadmeUrl(row.url);
  if (!url.ok) return bad(url.error, "url");
  const nameCheck = cleanReadmeText("name", row.name ?? row.suggested.name);
  const name = cell(nameCheck.ok ? nameCheck.value : new URL(url.value).hostname, LIMITS.name);
  // A raw `|` can survive URL serialization and would split the table row.
  const watchUrl = url.value.replace(/\|/g, "%7C");
  const category = cell(String(row.category ?? row.suggested.category ?? "To be determined"), 100);
  const reasonText =
    reason.value ??
    `Score 1/3: ${failed.map((f) => f.toLowerCase()).join("; ") || "see evaluation report"}`;
  const needText = need.value ?? (failed.join("; ") || "See evaluation report");
  const date = today();

  const won = await transition("submissions", row.id, "evaluated", "watchlisted", {
    actor,
    action: "submission.watchlist",
    fields: { decision: "watchlisted", decided_at: date },
    extra: (guard) => [
      {
        // Only runs when this call's CAS won. An existing row for the url is refreshed
        // (it keeps its id and date_added).
        sql:
          "INSERT INTO watchlist (name, url, category, date_added, reason_not_qualifying, criteria_need, last_reviewed)" +
          ` SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}` +
          " ON CONFLICT(url) DO UPDATE SET name = excluded.name, category = excluded.category," +
          " reason_not_qualifying = excluded.reason_not_qualifying, criteria_need = excluded.criteria_need," +
          " last_reviewed = excluded.last_reviewed",
        args: [
          name,
          watchUrl,
          category,
          date,
          cell(reasonText, LIMITS.watchNote),
          cell(needText, LIMITS.watchNote),
          date,
          ...guard.args,
        ],
      },
    ],
  });
  if (!won) return conflict("Submission was already changed by someone else");
  const dispatched = await dispatch("data-changed", {});
  return ok({ status: "watchlisted", dispatched });
}

export async function reevaluate(row: SubmissionRow, actor: string): Promise<Result> {
  if (row.status !== "evaluated" && row.status !== "failed") {
    return conflict(
      `Submission is '${row.status}'; only evaluated or failed rows can be re-evaluated`
    );
  }
  if (intakeRunnerMode() === "server") {
    // Refuse before the row leaves `evaluated`: a requeued row cannot be approved.
    const refusal = await dailyCapRefusal();
    if (refusal) return refusal;
  }
  const won = await transition("submissions", row.id, row.status, "queued", {
    actor,
    action: "submission.reevaluate",
    fields: { last_error: null },
  });
  if (!won) return conflict("Submission was already changed by someone else");
  if (intakeRunnerMode() === "server") return evaluateNow("submissions", row.id, actor);
  const dispatched = await dispatch("evaluate-submission", { submission_id: row.id });
  return ok({ status: "queued", dispatched });
}
