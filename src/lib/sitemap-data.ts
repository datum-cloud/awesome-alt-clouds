import { getPublishablePosts } from "./blog";
import { getAllCategorySlugs } from "./categories";
import { getClouds } from "./data/clouds";
import { getPublishableProfiles } from "./data/profiles";
import { buildSitemapChunks, type SitemapChunkName, type SitemapEntry } from "./sitemap-chunks";

/** Chunks for the live site: DB clouds/profiles, the content-collection blog, the publish gates. */
export async function getSitemapChunks(): Promise<Record<SitemapChunkName, SitemapEntry[]>> {
  const [clouds, profiles, posts] = await Promise.all([
    getClouds(),
    getPublishableProfiles(),
    getPublishablePosts(),
  ]);
  return buildSitemapChunks({
    categorySlugs: getAllCategorySlugs(clouds),
    profileSlugs: profiles.map((p) => p.id),
    postSlugs: posts.map((p) => p.id),
  });
}
