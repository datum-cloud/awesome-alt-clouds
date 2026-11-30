import { absoluteUrl, homepageUrl } from "./site-urls";

export type ChangeFreq = "weekly" | "monthly";

export interface SitemapEntry {
  loc: string;
  changefreq?: ChangeFreq;
  priority?: number;
}

/**
 * Named sitemap files (same names the retired `@astrojs/sitemap` integration produced):
 * sitemap-blog-0.xml, sitemap-clouds-0.xml, sitemap-categories-0.xml, and the remainder in
 * sitemap-pages-0.xml. Only chunks with at least one URL are listed in the index.
 */
export const SITEMAP_CHUNK_NAMES = ["blog", "clouds", "categories", "pages"] as const;
export type SitemapChunkName = (typeof SITEMAP_CHUNK_NAMES)[number];

/** Static pages that have no chunk of their own (the "pages" chunk). */
const STATIC_PAGES = ["list", "definitions", "submit", "watchlist", "compare", "extension"];

export interface SitemapSource {
  /** Slugs of categories that have at least one cloud. */
  categorySlugs: readonly string[];
  /** Slugs of publishable cloud profiles (the publish gate has already been applied). */
  profileSlugs: readonly string[];
  /** Ids of publishable blog posts. */
  postSlugs: readonly string[];
}

const dir = (path: string) => `${absoluteUrl(path)}/`;

export function buildSitemapChunks(
  source: SitemapSource
): Record<SitemapChunkName, SitemapEntry[]> {
  return {
    blog: [
      { loc: dir("blog"), changefreq: "weekly", priority: 0.8 },
      ...source.postSlugs.map((slug) => ({
        loc: dir(`blog/${slug}`),
        changefreq: "weekly" as const,
        priority: 0.8,
      })),
    ],
    clouds: source.profileSlugs.map((slug) => ({
      loc: dir(slug),
      changefreq: "monthly" as const,
      priority: 0.7,
    })),
    categories: source.categorySlugs.map((slug) => ({
      loc: dir(`categories/${slug}`),
      changefreq: "weekly" as const,
      priority: 0.75,
    })),
    pages: [{ loc: homepageUrl() }, ...STATIC_PAGES.map((page) => ({ loc: dir(page) }))],
  };
}

/** File name a chunk is served under, e.g. `sitemap-blog-0.xml`. */
export function chunkFileName(name: SitemapChunkName): string {
  return `sitemap-${name}-0.xml`;
}

/** Inverse of the route param: `blog-0` -> `blog`; anything else -> undefined. */
export function chunkFromParam(param: string | undefined): SitemapChunkName | undefined {
  return SITEMAP_CHUNK_NAMES.find((name) => `${name}-0` === param);
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function renderSitemap(entries: readonly SitemapEntry[]): string {
  const urls = entries.map((e) => {
    const parts = [`<loc>${xmlEscape(e.loc)}</loc>`];
    if (e.changefreq) parts.push(`<changefreq>${e.changefreq}</changefreq>`);
    if (e.priority !== undefined) parts.push(`<priority>${e.priority}</priority>`);
    return `  <url>${parts.join("")}</url>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

export function renderSitemapIndex(locs: readonly string[]): string {
  const items = locs.map((loc) => `  <sitemap><loc>${xmlEscape(loc)}</loc></sitemap>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items.join("\n")}\n</sitemapindex>\n`;
}
