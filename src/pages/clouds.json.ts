import type { APIRoute } from "astro";
import { getClouds } from "../lib/data/clouds";
import { jsonResponse } from "../lib/endpoints";

/** Same shape (and key order) as the retired public/clouds.json: no `slug`. */
export const GET: APIRoute = async () => {
  const clouds = await getClouds();
  return jsonResponse(
    clouds.map((c) => ({
      name: c.name,
      url: c.url,
      description: c.description,
      score: c.score,
      categories: c.categories,
      ...(c.unverified ? { unverified: true } : {}),
      ...(c.tags?.length ? { tags: c.tags } : {}),
      ...(c.dateAdded ? { dateAdded: c.dateAdded } : {}),
    }))
  );
};
