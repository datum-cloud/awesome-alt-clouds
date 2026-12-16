import type { APIRoute } from "astro";
import { xmlResponse } from "../lib/endpoints";
import { chunkFromParam, renderSitemap } from "../lib/sitemap-chunks";
import { getSitemapChunks } from "../lib/sitemap-data";

export const GET: APIRoute = async ({ params }) => {
  const name = chunkFromParam(params.chunk);
  if (!name) return new Response("Not found", { status: 404 });
  const entries = (await getSitemapChunks())[name];
  if (entries.length === 0) return new Response("Not found", { status: 404 });
  return xmlResponse(renderSitemap(entries));
};
