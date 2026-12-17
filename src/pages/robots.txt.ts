import { blockSearchBots } from "../lib/site";
import { absoluteUrl } from "../lib/site-urls";

// Reads no database data, so it is rendered once at build time.
export const prerender = true;

export async function GET() {
  const lines = blockSearchBots
    ? ["User-agent: *", "Disallow: /"]
    : [
        "User-agent: *",
        "Allow: /",
        "Disallow: /admin/",
        "Disallow: /api/admin/",
        "Disallow: /submit/status/",
        "",
        `Sitemap: ${absoluteUrl("sitemap-index.xml")}`,
      ];

  return new Response(lines.join("\n") + "\n", {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
