/**
 * Approve a submission inside the admin request (INTAKE_RUNNER=server), ported from
 * `approve_one` in scripts/approve_submission.py.
 *
 *   evaluated -> approving (CAS, stores the validated overrides)
 *   validate the new cloud (README-safe text, free slug and URL) BEFORE any model spend
 *   build the draft profile (bounded; null on timeout)
 *   ONE batch: approving -> approved (CAS + audit) then, each behind the CAS guard, the cloud,
 *   its tags, the draft profile, the watchlist removal and the cloud_id back-link
 *   dispatch `data-changed` best effort (README sync; the nightly sync is the fallback)
 *
 * Any validation or database error returns the row to `evaluated` with `last_error`, so a row
 * never stays `approving`.
 */
import { getDb } from "../../db";
import type { Result, SubmissionRow } from "../../admin/submissions";
import { validateOverrides } from "../../admin/submissions";
import { dispatch } from "../dispatch";
import { transition, type Guard, type Stmt } from "../repo";
import { insertCloudStmts, validateNewCloud, type CloudRow } from "./cloud-stmts";
import {
  buildProfile as defaultBuildProfile,
  upsertDraftProfileStmts,
  type ProfileRow,
  type ServiceInput,
} from "./profile";

const MAX_ERROR = 500;

export interface ApproveDeps {
  buildProfile?: (service: ServiceInput) => Promise<ProfileRow | null>;
  today?: string;
}

const conflict = (error: string): Result => ({ status: 409, body: { error } });

/** The URL as given plus, for a bare origin, the spelling with and without the trailing slash. */
function urlVariants(...urls: string[]): string[] {
  const out: string[] = [];
  for (const url of urls) {
    if (!url) continue;
    const candidates = [url];
    try {
      const path = new URL(url).pathname;
      if (path === "" || path === "/")
        candidates.push(url.replace(/\/+$/, ""), `${url.replace(/\/+$/, "")}/`);
    } catch {
      /* not a URL: exact match only */
    }
    for (const c of candidates) if (!out.includes(c)) out.push(c);
  }
  return out;
}

function watchlistRemovalStmts(guard: Guard, ...urls: string[]): Stmt[] {
  const variants = urlVariants(...urls);
  const marks = variants.map(() => "?").join(", ");
  return [
    {
      sql: `DELETE FROM watchlist_evidence WHERE watchlist_id IN (SELECT id FROM watchlist WHERE url IN (${marks})) AND ${guard.sql}`,
      args: [...variants, ...guard.args],
    },
    {
      sql: `DELETE FROM watchlist WHERE url IN (${marks}) AND ${guard.sql}`,
      args: [...variants, ...guard.args],
    },
  ];
}

function message(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, MAX_ERROR);
}

async function backToEvaluated(id: number, actor: string, error: string): Promise<void> {
  try {
    await transition("submissions", id, "approving", "evaluated", {
      actor,
      action: "submission.approve_failed",
      fields: { last_error: error },
    });
  } catch (e) {
    console.error(`could not return submission ${id} to evaluated:`, message(e));
  }
}

export async function approveSubmission(
  row: SubmissionRow,
  actor: string,
  rawOverrides: unknown,
  deps: ApproveDeps = {}
): Promise<Result> {
  if (row.status !== "evaluated") return conflict(`Submission is '${row.status}', not 'evaluated'`);
  const checked = validateOverrides(rawOverrides, row);
  if (!checked.ok) {
    return { status: 400, body: { error: checked.error, field: checked.field } };
  }
  const v = checked.value as {
    name: string;
    description: string;
    url: string;
    category: string;
    tags: string[];
    score: number;
  };
  const claimed = await transition("submissions", row.id, "evaluated", "approving", {
    actor,
    action: "submission.approve",
    fields: { overrides: checked.value, last_error: null },
  });
  if (!claimed) return conflict("Submission was already changed by someone else");

  const today = deps.today ?? new Date().toISOString().slice(0, 10);
  const cloud: CloudRow = {
    name: v.name,
    url: v.url,
    description: v.description,
    score: v.score,
    category: v.category,
    unverified: false,
    tags: [...v.tags],
    dateAdded: today,
  };

  let slug: string;
  try {
    slug = await validateNewCloud(cloud);
  } catch (e) {
    await backToEvaluated(row.id, actor, message(e));
    return conflict(`Not approved: ${message(e)}`);
  }

  const profile = await (deps.buildProfile ?? ((s: ServiceInput) => defaultBuildProfile(s)))({
    name: cloud.name,
    url: cloud.url,
    score: cloud.score,
    category: cloud.category,
    description: cloud.description,
  });

  let won: boolean;
  try {
    won = await transition("submissions", row.id, "approving", "approved", {
      actor,
      action: "submission.approved",
      fields: { decision: "approved", decided_at: today, last_error: null },
      extra: (guard) => {
        const stmts: Stmt[] = [...insertCloudStmts(cloud, slug, guard)];
        if (profile) {
          try {
            stmts.push(...upsertDraftProfileStmts(profile, cloud.url, guard));
          } catch (e) {
            console.warn(`skipping profile for ${cloud.name}:`, message(e));
          }
        }
        stmts.push(...watchlistRemovalStmts(guard, cloud.url, row.url));
        stmts.push({
          sql: `UPDATE submissions SET cloud_id = (SELECT id FROM clouds WHERE url = ?) WHERE id = ? AND ${guard.sql}`,
          args: [cloud.url, row.id, ...guard.args],
        });
        return stmts;
      },
    });
  } catch (e) {
    const db = await getDb();
    const { rows } = await db.execute({
      sql: "SELECT status FROM submissions WHERE id = ?",
      args: [row.id],
    });
    if (rows.length && String(rows[0].status) === "approved") {
      return conflict("Submission was already approved");
    }
    await backToEvaluated(row.id, actor, message(e));
    return conflict(`Not approved: ${message(e)}`);
  }
  if (!won) return conflict("Submission was changed by someone else while it was being approved");

  let dispatched: boolean;
  try {
    dispatched = await dispatch("data-changed", {});
  } catch {
    dispatched = false; // README sync is best effort; the nightly sync catches up
  }
  const db = await getDb();
  const wroteProfile =
    profile !== null &&
    (
      await db.execute({
        sql: "SELECT 1 AS x FROM profiles WHERE cloud_id = (SELECT id FROM clouds WHERE url = ?)",
        args: [cloud.url],
      })
    ).rows.length > 0;
  return {
    status: 200,
    body: {
      ok: true,
      status: "approved",
      slug,
      profile: wroteProfile ? "created" : "skipped",
      dispatched,
    },
  };
}
