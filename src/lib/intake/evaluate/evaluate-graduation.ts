/**
 * Evaluate one graduation request, ported from `evaluate_row` in scripts/evaluate_graduation.py.
 * The cloud and its URL come from the database row, never from request text. The row moves
 * queued -> evaluating -> evaluated | duplicate (cloud already verified) | failed; the cloud
 * itself is never touched here.
 */
import { getDb } from "../../db";
import { CATEGORIES } from "../../taxonomy";
import { transition } from "../repo";
import { normalizeClassification } from "./classify";
import { assertNotCancelled, type EvaluateOutcome, type EvaluateRowDeps } from "./evaluate-row";
import { evaluateService, generateMetadata, type Metadata } from "./evaluate-service";
import { renderResultMarkdown } from "./report";

const ACTOR = "evaluate";
const MAX_ERROR = 500;
const CRITERIA_KEYS = ["pricing", "self_service", "sla"] as const;

const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

interface GradCloud {
  name: string;
  url: string;
  description: string;
  category: string;
  unverified: boolean;
  tags: string[];
}

async function cloudFor(gid: number): Promise<GradCloud | null> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT c.id AS id, c.name AS name, c.url AS url, c.description AS description," +
      " c.category AS category, c.unverified AS unverified FROM graduation_requests g" +
      " JOIN clouds c ON c.id = g.cloud_id WHERE g.id = ?",
    args: [gid],
  });
  if (!rows.length) return null;
  const r = rows[0];
  const tags = await db.execute({
    sql: "SELECT tag FROM cloud_tags WHERE cloud_id = ? ORDER BY position",
    args: [Number(r.id)],
  });
  return {
    name: String(r.name),
    url: String(r.url),
    description: String(r.description),
    category: String(r.category),
    unverified: Number(r.unverified) === 1,
    tags: tags.rows.map((t) => String(t.tag)),
  };
}

function describeError(e: unknown): string {
  const name = e instanceof Error ? e.name : "Error";
  let message = e instanceof Error ? e.message : String(e);
  const key = process.env.ANTHROPIC_API_KEY;
  if (key) message = message.split(key).join("[redacted]");
  return `${name}: ${message}`.slice(0, MAX_ERROR);
}

export async function evaluateGraduationRow(
  id: number,
  deps: EvaluateRowDeps = {}
): Promise<EvaluateOutcome> {
  const db = await getDb();
  const exists = await db.execute({
    sql: "SELECT 1 AS x FROM graduation_requests WHERE id = ?",
    args: [id],
  });
  if (!exists.rows.length) throw new Error(`no graduation request ${id}`);

  const claimed = await transition("graduation_requests", id, "queued", "evaluating", {
    actor: ACTOR,
    action: "graduation.evaluate_start",
  });
  if (!claimed) return "skipped";

  try {
    const cloud = await cloudFor(id);
    if (!cloud) throw new Error("the cloud no longer exists");
    if (!cloud.unverified) {
      assertNotCancelled(deps.signal);
      await transition("graduation_requests", id, "evaluating", "duplicate", {
        actor: ACTOR,
        action: "graduation.already_verified",
        fields: {
          report_md:
            "## Already verified\n\n" +
            `**${cloud.name}** is no longer flagged Emerging & Unverified (listed under ` +
            `**${cloud.category}**), so there is nothing to graduate.\n`,
          evaluated_at: nowIso(),
          last_error: null,
        },
      });
      return "duplicate";
    }

    const result = await (deps.evaluate ?? evaluateService)(cloud.url, deps);
    let metadata: Metadata | null = result.aiMetadata ?? null;
    if (!metadata) {
      metadata = await (deps.generate ?? generateMetadata)(cloud.url, result.pageContent, deps);
      if (metadata) result.aiMetadata = metadata;
    }
    const m = (metadata ?? {}) as Partial<Metadata>;

    // Graduating removes the badge; the category only changes when there is a better fit.
    const category =
      typeof m.category === "string" && (CATEGORIES as readonly string[]).includes(m.category)
        ? m.category
        : cloud.category;
    // Tags must be valid for the category the cloud will land in.
    const classified: Record<string, unknown> = {
      category,
      tags: m.tags && m.tags.length ? [...m.tags] : [...cloud.tags],
    };
    normalizeClassification(classified);
    if ((classified.tags as string[]).length === 0 && cloud.tags.length) {
      // All model tags were invalid here: keep the curated ones instead of wiping them.
      classified.tags = [...cloud.tags];
      normalizeClassification(classified);
    }
    const suggested = {
      name: cloud.name,
      description: m.description || cloud.description,
      category: classified.category,
      tags: classified.tags,
    };

    assertNotCancelled(deps.signal);
    await transition("graduation_requests", id, "evaluating", "evaluated", {
      actor: ACTOR,
      action: "graduation.evaluate_finish",
      fields: {
        score: result.score,
        criteria: Object.fromEntries(
          CRITERIA_KEYS.slice(0, result.criteria.length).map((k, i) => [
            k,
            Boolean(result.criteria[i].passed),
          ])
        ),
        report_md: renderResultMarkdown(result, result.aiMetadata ?? null),
        suggested,
        target_category: classified.category,
        evaluated_at: nowIso(),
        last_error: null,
      },
    });
    return "evaluated";
  } catch (e) {
    try {
      await transition("graduation_requests", id, "evaluating", "failed", {
        actor: ACTOR,
        action: "graduation.evaluate_fail",
        fields: { last_error: describeError(e) },
      });
    } catch (e2) {
      console.error(`could not mark graduation request ${id} failed:`, describeError(e2));
    }
    return "failed";
  }
}
