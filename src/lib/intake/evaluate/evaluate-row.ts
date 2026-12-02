/**
 * Evaluate one submission row, ported from `evaluate_row` in scripts/evaluate_submission.py.
 * The row moves queued -> evaluating -> evaluated | duplicate | failed, every step a
 * compare-and-set plus an audit row (`transition`), so a second claimant gets "skipped".
 */
import { loadClouds } from "../../data/clouds";
import { getDb } from "../../db";
import { normalizeDomain } from "../duplicates";
import { transition } from "../repo";
import {
  findDuplicate,
  findFuzzyName,
  findWatchlistMatch,
  type DuplicateKind,
  type ListedCloud,
} from "./duplicate-check";
import {
  evaluateService,
  generateMetadata,
  type EvaluateDeps,
  type Metadata,
  type ServiceResult,
} from "./evaluate-service";
import { renderResultMarkdown } from "./report";

export type EvaluateOutcome = "evaluated" | "duplicate" | "failed" | "skipped";

export interface EvaluateRowDeps extends EvaluateDeps {
  evaluate?: typeof evaluateService;
  generate?: typeof generateMetadata;
  /** Fired when the request deadline passed: the attempt must not write a result. */
  signal?: AbortSignal;
}

/** Throws once the attempt was cancelled, so a late result never overwrites a newer state. */
export function assertNotCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Evaluation was cancelled at the request deadline");
}

const CRITERIA_KEYS = ["pricing", "self_service", "sla"] as const;
const MAX_ERROR = 500;
const ACTOR = "evaluate";

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function duplicateReport(kind: DuplicateKind, match: ListedCloud): string {
  const how =
    kind === "exact_domain"
      ? "the same domain"
      : kind === "redirect_domain"
        ? "a domain it redirects to (confirmed via HTTP redirect)"
        : "a similar name";
  return `## Duplicate\n\nThis service is already listed: **[${match.name ?? "Unknown"}](${match.url ?? ""})** shares ${how}.\n`;
}

/** `{ suggested, name }`, falling back to the scraped company name when there is no metadata. */
function suggestedAndName(result: ServiceResult, metadata: Metadata | null) {
  if (metadata) {
    return {
      suggested: {
        name: metadata.name ?? null,
        description: metadata.description ?? null,
        category: metadata.category ?? null,
        tags: [...(metadata.tags ?? [])],
      },
      name: metadata.name || result.companyName,
    };
  }
  return {
    suggested: {
      name: result.companyName,
      description: null,
      category: null,
      tags: [] as string[],
    },
    name: result.companyName,
  };
}

/** `Name: message`, with the model key removed and at most 500 characters. */
function describeError(e: unknown): string {
  const name = e instanceof Error ? e.name : "Error";
  let message = e instanceof Error ? e.message : String(e);
  const key = process.env.ANTHROPIC_API_KEY;
  if (key) message = message.split(key).join("[redacted]");
  return `${name}: ${message}`.slice(0, MAX_ERROR);
}

export async function evaluateSubmissionRow(
  id: number,
  deps: EvaluateRowDeps = {}
): Promise<EvaluateOutcome> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql: "SELECT url FROM submissions WHERE id = ?",
    args: [id],
  });
  if (rows.length === 0) throw new Error(`no submission ${id}`);
  const url = String(rows[0].url);

  const claimed = await transition("submissions", id, "queued", "evaluating", {
    actor: ACTOR,
    action: "evaluate.start",
  });
  if (!claimed) return "skipped";

  try {
    const clouds: ListedCloud[] = await loadClouds(db, { includeHidden: true });
    const dup = await findDuplicate(url, "", clouds, deps);
    if (dup && (dup.kind === "exact_domain" || dup.kind === "redirect_domain")) {
      assertNotCancelled(deps.signal);
      await transition("submissions", id, "evaluating", "duplicate", {
        actor: ACTOR,
        action: "evaluate.duplicate",
        fields: {
          decision: "duplicate",
          report_md: duplicateReport(dup.kind, dup.entry),
          evaluated_at: nowIso(),
          last_error: null,
        },
      });
      return "duplicate";
    }

    const result = await (deps.evaluate ?? evaluateService)(url, deps);
    let metadata = result.aiMetadata ?? null;
    if (!metadata)
      metadata = await (deps.generate ?? generateMetadata)(url, result.pageContent, deps);
    const { suggested, name } = suggestedAndName(result, metadata);
    if (metadata) {
      result.aiMetadata = metadata;
      result.companyName = name;
    }

    let reportMd = renderResultMarkdown(result, result.aiMetadata ?? null);
    const notes: string[] = [];
    const fuzzy = findFuzzyName(normalizeDomain(url), name ?? "", clouds);
    if (fuzzy?.kind === "fuzzy_name") {
      notes.push(
        `Possible duplicate of **${fuzzy.entry.name}** (${fuzzy.entry.url}): similar name.`
      );
    }
    const watch = await findWatchlistMatch(url);
    if (watch) {
      notes.push(
        `On the watchlist as **${watch.name}** (needed: ${watch.criteriaNeed || "see watchlist"}).`
      );
    }
    if (notes.length) reportMd += `\n---\n\n${notes.join("\n\n")}\n`;

    const criteria = Object.fromEntries(
      CRITERIA_KEYS.slice(0, result.criteria.length).map((k, i) => [
        k,
        Boolean(result.criteria[i].passed),
      ])
    );
    assertNotCancelled(deps.signal);
    await transition("submissions", id, "evaluating", "evaluated", {
      actor: ACTOR,
      action: "evaluate.finish",
      fields: {
        name,
        score: result.score,
        criteria,
        category: metadata?.category ?? null,
        tags: [...(metadata?.tags ?? [])],
        report_md: reportMd,
        suggested,
        evaluated_at: nowIso(),
        last_error: null,
        decision: "pending",
      },
    });
    return "evaluated";
  } catch (e) {
    try {
      await transition("submissions", id, "evaluating", "failed", {
        actor: ACTOR,
        action: "evaluate.fail",
        fields: { last_error: describeError(e) },
      });
    } catch (e2) {
      console.error(`could not mark submission ${id} failed:`, describeError(e2));
    }
    return "failed";
  }
}
