import type { APIRoute } from "astro";
import { xmlResponse } from "../lib/endpoints";
import { absoluteUrl } from "../lib/site-urls";
import { chunkFileName, renderSitemapIndex, SITEMAP_CHUNK_NAMES } from "../lib/sitemap-chunks";
import { getSitemapChunks } from "../lib/sitemap-data";

export const GET: APIRoute = async () => {
  const chunks = await getSitemapChunks();
  const locs = SITEMAP_CHUNK_NAMES.filter((name) => chunks[name].length > 0).map((name) =>
    absoluteUrl(chunkFileName(name))
  );
  return xmlResponse(renderSitemapIndex(locs));
};
