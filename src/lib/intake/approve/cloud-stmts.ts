/**
 * Cloud writes for the in-server approve, ported from scripts/lib/clouds_repo.py
 * (`validate_new_cloud`, `insert_cloud_stmts`, `url_key`). Statements take an optional
 * `transition` guard: inside an approve batch every write must only run when the batch's
 * compare-and-set won (TS `transition` does not abort the batch on a lost CAS).
 */
import { RESERVED_SLUGS, slugify } from "../../clouds";
import { getDb } from "../../db";
import { cleanReadmeText, cleanReadmeUrl } from "../../readme-text";
import { CATEGORIES, isValidTag } from "../../taxonomy";
import type { Guard, Stmt } from "../repo";

export interface CloudRow {
  name: string;
  url: string;
  description: string;
  score: number;
  category: string;
  unverified: boolean;
  tags: string[];
  dateAdded: string | null;
}

/** Duplicate key: lowercase host without `www.` plus the path without trailing slashes. */
export function urlKey(url: string): string {
  let raw = url.trim().toLowerCase();
  if (!raw.includes("://")) raw = `https://${raw}`;
  try {
    const u = new URL(raw);
    const host = u.hostname.startsWith("www.") ? u.hostname.slice(4) : u.hostname;
    return host + u.pathname.replace(/\/+$/, "");
  } catch {
    return raw;
  }
}

function validateFields(row: Pick<CloudRow, "category" | "tags" | "score">): void {
  if (!(CATEGORIES as readonly string[]).includes(row.category))
    throw new Error(`unknown category '${row.category}'`);
  const bad = row.tags.filter((t) => !isValidTag(t));
  if (bad.length) throw new Error(`invalid tags: ${bad.join(", ")}`);
  if (row.score !== 2 && row.score !== 3) throw new Error(`score must be 2 or 3, got ${row.score}`);
}

/**
 * Graduate a cloud: a NARROW update of score, category and the `unverified` flag plus its tags
 * (never name/url/description/date_added). The UPDATE only matches while the cloud is still
 * unverified; when it does not (already graduated, deleted) the next insert violates
 * `cloud_tags.cloud_id NOT NULL` and aborts the WHOLE batch, transition included. Port of
 * `graduate_cloud_stmts` in scripts/lib/clouds_repo.py, plus the CAS guard on every write.
 */
export function graduateCloudStmts(
  cloudId: number,
  v: { score: number; category: string; tags: string[] },
  guard: Guard = ALWAYS
): Stmt[] {
  validateFields(v);
  return [
    {
      sql:
        "UPDATE clouds SET score = ?, unverified = 0, category = ?," +
        ` updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ? AND unverified = 1 AND ${guard.sql}`,
      args: [v.score, v.category, cloudId, ...guard.args],
    },
    {
      // changes() is the UPDATE's: 0 while the guard holds means the cloud was not unverified.
      sql: `INSERT INTO cloud_tags (cloud_id, tag, position) SELECT NULL, 'guard', 0 WHERE changes() = 0 AND ${guard.sql}`,
      args: [...guard.args],
    },
    {
      sql: `DELETE FROM cloud_tags WHERE cloud_id = ? AND ${guard.sql}`,
      args: [cloudId, ...guard.args],
    },
    ...v.tags.map((tag, position) => ({
      sql: `INSERT INTO cloud_tags (cloud_id, tag, position) SELECT ?, ?, ? WHERE ${guard.sql}`,
      args: [cloudId, tag, position, ...guard.args],
    })),
  ];
}

/** Check that `row` can be inserted as a new cloud (README-safe text, free URL); returns its slug. */
export async function validateNewCloud(row: CloudRow): Promise<string> {
  validateFields(row);
  for (const [field, v] of [
    ["name", row.name],
    ["description", row.description],
  ] as const) {
    const c = cleanReadmeText(field, v);
    if (!c.ok) throw new Error(c.error);
  }
  const u = cleanReadmeUrl(row.url);
  if (!u.ok) throw new Error(u.error);

  const slug = slugify(row.name);
  if (!slug) throw new Error(`name '${row.name}' produces an empty slug`);
  if (RESERVED_SLUGS.has(slug)) throw new Error(`slug '${slug}' is reserved`);
  const db = await getDb();
  const key = urlKey(row.url);
  const { rows } = await db.execute("SELECT url FROM clouds");
  if (rows.some((r) => urlKey(String(r.url)) === key))
    throw new Error(`duplicate url '${row.url}'`);
  return freeSlug(slug, row.url);
}

/**
 * Two providers can share a name (particle.io and particle.ai). The later one gets its slug
 * from its domain, then a number. Port of `_free_slug` in scripts/lib/clouds_repo.py.
 */
async function freeSlug(slug: string, url: string): Promise<string> {
  const db = await getDb();
  const { rows } = await db.execute("SELECT slug FROM clouds");
  const taken = new Set(rows.map((r) => String(r.slug)));
  if (!taken.has(slug)) return slug;
  const base = slugify(urlKey(url).split("/")[0]);
  let candidate = base;
  for (let n = 2; taken.has(candidate) || RESERVED_SLUGS.has(candidate); n++) {
    candidate = `${base}-${n}`;
  }
  return candidate;
}

const ALWAYS: Guard = { sql: "? IS NOT NULL", args: ["always"] };

/** Insert the cloud and its tags (tags resolve the id by url). Run in ONE batch. */
export function insertCloudStmts(row: CloudRow, slug: string, guard: Guard = ALWAYS): Stmt[] {
  const stmts: Stmt[] = [
    {
      sql:
        "INSERT INTO clouds (slug, name, url, description, score, unverified, category, date_added)" +
        ` SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
      args: [
        slug,
        row.name,
        row.url,
        row.description,
        row.score,
        row.unverified ? 1 : 0,
        row.category,
        row.dateAdded,
        ...guard.args,
      ],
    },
  ];
  row.tags.forEach((tag, position) => {
    stmts.push({
      sql:
        "INSERT INTO cloud_tags (cloud_id, tag, position)" +
        ` SELECT (SELECT id FROM clouds WHERE url = ?), ?, ? WHERE ${guard.sql}`,
      args: [row.url, tag, position, ...guard.args],
    });
  });
  return stmts;
}
