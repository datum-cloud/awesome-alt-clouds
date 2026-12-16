/** Quick duplicate check for the public form. normalize* mirror scripts/check_duplicates.py. */
import type { CloudWithSlug } from "../clouds";
import { loadClouds } from "../data/clouds";
import { getDb } from "../db";

const NAME_NOISE = new Set(["cloud", "ai", "labs", "inc", "io", "the"]);

/** Bare domain: no scheme, www, port, path or query. "" when it does not look like a domain. */
export function normalizeDomain(url: string): string {
  let s = url.trim().toLowerCase();
  if (!s.startsWith("http://") && !s.startsWith("https://")) s = `https://${s}`;
  let host: string;
  try {
    host = new URL(s).host;
  } catch {
    return "";
  }
  host = host.split(":")[0];
  if (host.startsWith("www.")) host = host.slice(4);
  if (host.includes(" ") || !host.includes(".")) return "";
  return host;
}

/** Lowercase, punctuation to spaces, noise words dropped (same as normalize_name in Python). */
export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !NAME_NOISE.has(w))
    .join(" ");
}

/**
 * A listed cloud on the same domain, or a pseudo-cloud (empty slug) for a non-terminal
 * submission on the same domain.
 */
export async function findListedDuplicate(url: string): Promise<CloudWithSlug | undefined> {
  const domain = normalizeDomain(url);
  if (!domain) return undefined;
  const db = await getDb();
  const listed = (await loadClouds(db, { includeHidden: true })).find(
    (c) => normalizeDomain(c.url) === domain
  );
  if (listed) return listed;
  const { rows } = await db.execute(
    "SELECT url FROM submissions WHERE status IN ('queued','evaluating','evaluated','approving')"
  );
  const pending = rows.find((r) => normalizeDomain(String(r.url)) === domain);
  if (!pending) return undefined;
  return {
    slug: "",
    name: domain,
    // Only the domain: the stored URL (path/query) belongs to another visitor's pending submission.
    url: domain,
    description: "Already submitted and under review.",
    score: 2,
    categories: [],
  };
}
