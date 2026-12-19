import { CATEGORIES } from "./taxonomy";

export interface Cloud {
  name: string;
  url: string;
  description: string;
  score: 2 | 3;
  categories: string[];
  tags?: string[];
  unverified?: boolean;
  dateAdded?: string;
  favorite?: boolean;
}

export interface CloudWithSlug extends Cloud {
  slug: string;
}

/**
 * Slugs that must remain owned by static routes / public files.
 * If a cloud's slug ever equals one of these, `withSlugs` throws (see below).
 * Items with dots cannot realistically collide with a slug (slugify strips dots),
 * but they are kept here for defense-in-depth and documentation.
 */
export const RESERVED_SLUGS = new Set<string>([
  "blog",
  "submit",
  "watchlist",
  "compare",
  "categories",
  "list",
  "definitions",
  "extension",
  "404",
  "clouds.json",
  "llms.txt",
  "llms-full.txt",
  "watchlist.json",
  "og-image.png",
  "altclouds-logo.png",
  "favicon.svg",
  "favicon-32.png",
  "apple-touch-icon.png",
  "logos",
  "robots.txt",
  "cname",
  "rss.xml",
  "sitemap-index.xml",
  "healthz",
  "awesome",
  "admin",
]);

/** Canonical slug derivation. Lowercase, alphanumeric, dash-separated. */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Attach a slug to every cloud, failing loudly on an empty slug, a reserved
 * path, or a collision between two clouds. Used by the data layer.
 *
 * A cloud that already carries a slug (the `clouds.slug` column) keeps it: a
 * rename keeps the stored slug (see `update_cloud` in scripts/lib/clouds_repo.py),
 * and profiles join on that column. Only clouds without one get `slugify(name)`.
 */
export function withSlugs(clouds: (Cloud & { slug?: string })[]): CloudWithSlug[] {
  const seen = new Map<string, string>();
  const result: CloudWithSlug[] = [];

  for (const cloud of clouds) {
    const slug = cloud.slug ?? slugify(cloud.name);

    if (!slug) {
      throw new Error(
        `[clouds] Cloud name "${cloud.name}" slugifies to an empty string. Rename it in the admin console.`
      );
    }

    if (RESERVED_SLUGS.has(slug)) {
      throw new Error(
        `[clouds] Cloud "${cloud.name}" slugifies to reserved path "${slug}". ` +
          `Reserved paths cannot be used as cloud slugs. Rename it in the admin console.`
      );
    }

    const prior = seen.get(slug);
    if (prior) {
      throw new Error(
        `[clouds] Slug collision detected: "${prior}" and "${cloud.name}" both produce slug "${slug}". ` +
          `Rename one of them in the admin console.`
      );
    }
    seen.set(slug, cloud.name);

    result.push({ ...cloud, slug });
  }

  return result;
}

export function getCategories(clouds: readonly Cloud[]): string[] {
  const set = new Set<string>();
  for (const cloud of clouds) {
    for (const cat of cloud.categories) set.add(cat);
  }
  // Taxonomy order first; any category not in the taxonomy (legacy data) follows alphabetically.
  const known = CATEGORIES.filter((c) => set.has(c));
  const extra = [...set].filter((c) => !(CATEGORIES as readonly string[]).includes(c)).sort();
  return ["All", ...known, ...extra];
}

export function categoryToSlug(cat: string): string {
  return cat
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function countByCategory(clouds: readonly Cloud[], category: string): number {
  if (category === "All") return clouds.length;
  return clouds.filter((c) => c.categories.includes(category)).length;
}

/** Count of clouds per tag, across all clouds. */
export function getTagCounts(clouds: readonly Cloud[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const cloud of clouds) {
    const tags = cloud.unverified ? [...(cloud.tags ?? []), "unverified"] : (cloud.tags ?? []);
    for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return counts;
}

/**
 * Hand-picked logos (in `public/logos/`) for providers whose favicon the Google service
 * can't resolve (e.g. an inline `data:` favicon), keyed by hostname without `www.`.
 */
const LOGO_OVERRIDES: Record<string, string> = {
  "9router.com": "logos/9router.svg",
};

/** Favicon-based logo for a provider URL (Google s2 service; 64px renders crisp at 40px). */
export function logoUrl(url: string, size = 64): string {
  try {
    const host = new URL(url).hostname;
    const override = LOGO_OVERRIDES[host.replace(/^www\./, "")];
    if (override) return `${import.meta.env.BASE_URL}${override}`;
    return `https://www.google.com/s2/favicons?domain=${host}&sz=${size}`;
  } catch {
    return "";
  }
}

/** Where a list/grid item points: its published profile, else the provider site. */
export function cloudLink(
  cloud: CloudWithSlug,
  publishedSlugs: ReadonlySet<string>,
  base: string
): { href: string; external: boolean } {
  return publishedSlugs.has(cloud.slug)
    ? { href: `${base}${cloud.slug}/`, external: false }
    : { href: cloud.url, external: true };
}

/** Newest first by `dateAdded` (entries without a date sort last). */
export function newestClouds<T extends Cloud>(clouds: readonly T[], limit: number): T[] {
  return [...clouds]
    .sort((a, b) => (b.dateAdded ?? "").localeCompare(a.dateAdded ?? ""))
    .slice(0, limit);
}
