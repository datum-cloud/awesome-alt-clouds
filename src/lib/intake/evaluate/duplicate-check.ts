/**
 * Duplicate detection for the evaluator, ported from scripts/check_duplicates.py
 * (`check_clouds_json`, `resolve_final_domain`, `check_clouds_json_with_redirects`,
 * `find_watchlist_match`). Fail-open: a failed live check never blocks a submission.
 */
import { getDb } from "../../db";
import { normalizeDomain, normalizeName } from "../duplicates";
import { safeFetch, type SafeFetchOptions } from "./safe-fetch";

export interface ListedCloud {
  name: string;
  url: string;
}

export type DuplicateKind = "exact_domain" | "fuzzy_name" | "redirect_domain";

export interface DuplicateMatch {
  kind: DuplicateKind;
  entry: ListedCloud;
}

export interface DuplicateDeps {
  fetchImpl?: SafeFetchOptions["fetchImpl"];
  lookup?: SafeFetchOptions["lookup"];
}

const MIN_TOKEN = 4;

/** An exact domain match, else the first fuzzy name match, else null (token sets, not substrings). */
export function findFuzzyName(
  submittedDomain: string,
  submittedName: string,
  clouds: readonly ListedCloud[]
): DuplicateMatch | null {
  const normSubmitted = normalizeName(submittedName);
  let fuzzy: ListedCloud | null = null;
  for (const entry of clouds) {
    const entryDomain = normalizeDomain(entry.url ?? "");
    if (entryDomain && entryDomain === submittedDomain) return { kind: "exact_domain", entry };
    if (fuzzy === null && normSubmitted) {
      const normEntry = normalizeName(entry.name ?? "");
      if (!normEntry) continue;
      if (normSubmitted === normEntry) {
        fuzzy = entry;
        continue;
      }
      if (normSubmitted.length >= MIN_TOKEN && normEntry.length >= MIN_TOKEN) {
        const a = new Set(normSubmitted.split(" ").filter((t) => t.length >= MIN_TOKEN));
        const b = normEntry.split(" ").filter((t) => t.length >= MIN_TOKEN);
        if (a.size > 0 && b.some((t) => a.has(t))) fuzzy = entry;
      }
    }
  }
  return fuzzy ? { kind: "fuzzy_name", entry: fuzzy } : null;
}

/** The normalised domain `url` lands on after redirects, or "" on any failure. */
async function resolveFinalDomain(url: string, deps: DuplicateDeps): Promise<string> {
  try {
    const res = await safeFetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; AwesomeAltCloudsBot/1.0)" },
      timeoutMs: 10_000,
      maxBytes: 1,
      ...deps,
    });
    return normalizeDomain(res.url);
  } catch {
    return "";
  }
}

/** `find_duplicate`: a name/domain match, upgraded by at most two live redirect checks. */
export async function findDuplicate(
  url: string,
  name: string,
  clouds: readonly ListedCloud[],
  deps: DuplicateDeps = {}
): Promise<DuplicateMatch | null> {
  const submittedDomain = normalizeDomain(url);
  const match = findFuzzyName(submittedDomain, name, clouds);
  if (match?.kind === "exact_domain") return match;

  const submittedFinal = await resolveFinalDomain(url, deps);
  if (match?.kind === "fuzzy_name") {
    const candidateFinal = await resolveFinalDomain(match.entry.url ?? "", deps);
    if (submittedFinal && candidateFinal && submittedFinal === candidateFinal) {
      return { kind: "redirect_domain", entry: match.entry };
    }
    return match;
  }
  if (submittedFinal && submittedFinal !== submittedDomain) {
    const entry = clouds.find((c) => normalizeDomain(c.url ?? "") === submittedFinal);
    if (entry) return { kind: "redirect_domain", entry };
  }
  return null;
}

export interface WatchlistMatch {
  name: string;
  url: string;
  criteriaNeed: string;
}

/** The watchlist row on the same domain as `url`, or null. Never throws. */
export async function findWatchlistMatch(url: string): Promise<WatchlistMatch | null> {
  const domain = normalizeDomain(url);
  if (!domain) return null;
  try {
    const db = await getDb();
    const { rows } = await db.execute("SELECT name, url, criteria_need FROM watchlist ORDER BY id");
    const hit = rows.find((r) => normalizeDomain(String(r.url)) === domain);
    return hit
      ? { name: String(hit.name), url: String(hit.url), criteriaNeed: String(hit.criteria_need) }
      : null;
  } catch {
    return null;
  }
}
