import type { Client } from "@libsql/client";
import { withSlugs, type Cloud, type CloudWithSlug } from "../clouds";
import { getDb } from "../db";
import { CATEGORIES } from "../taxonomy";
import { CACHE_TTL_MS, cached } from "./cache";

/**
 * Read every cloud from the database in README order (taxonomy category order,
 * then case-insensitive name). Mirrors `list_clouds` in `scripts/lib/clouds_repo.py`.
 */
export async function loadClouds(
  db: Client,
  { includeHidden = false }: { includeHidden?: boolean } = {}
): Promise<CloudWithSlug[]> {
  // Hidden (unpublished) clouds stay out of every public view; duplicate checks pass
  // includeHidden so an unpublished provider is still recognised.
  const [cloudRows, tagRows] = await Promise.all([
    db.execute(
      "SELECT id, slug, name, url, description, score, unverified, category, date_added FROM clouds" +
        (includeHidden ? "" : " WHERE hidden = 0") +
        " ORDER BY lower(name), id"
    ),
    db.execute("SELECT cloud_id, tag FROM cloud_tags ORDER BY cloud_id, position"),
  ]);

  const tagsById = new Map<number, string[]>();
  for (const row of tagRows.rows) {
    const id = Number(row.cloud_id);
    const list = tagsById.get(id);
    if (list) list.push(String(row.tag));
    else tagsById.set(id, [String(row.tag)]);
  }

  const order = new Map<string, number>(CATEGORIES.map((c, i) => [c, i]));
  const rank = (category: string) => order.get(category) ?? order.size;

  const rows = cloudRows.rows.map((row) => {
    const cloud: Cloud & { slug: string } = {
      // The stored slug, not slugify(name): it survives a rename and is what profiles join on.
      slug: String(row.slug ?? ""),
      name: String(row.name),
      url: String(row.url),
      description: String(row.description),
      score: Number(row.score) as 2 | 3,
      categories: [String(row.category)],
    };
    const tags = tagsById.get(Number(row.id));
    if (tags?.length) cloud.tags = tags;
    if (Number(row.unverified) === 1) cloud.unverified = true;
    if (row.date_added) cloud.dateAdded = String(row.date_added);
    return cloud;
  });
  // Array.prototype.sort is stable, so the name order survives within a category.
  rows.sort((a, b) => rank(a.categories[0]) - rank(b.categories[0]));
  return withSlugs(rows);
}

export function getClouds(): Promise<CloudWithSlug[]> {
  return cached("clouds", CACHE_TTL_MS, async () => loadClouds(await getDb()));
}

export async function getCloudBySlug(slug: string): Promise<CloudWithSlug | undefined> {
  return (await getClouds()).find((c) => c.slug === slug);
}
