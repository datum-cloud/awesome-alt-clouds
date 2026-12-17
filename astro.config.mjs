import { defineConfig } from "astro/config";
import mdx from "@astrojs/mdx";
import node from "@astrojs/node";
import tailwindcss from "@tailwindcss/vite";
import { siteConfig } from "./site.config.mjs";
import { legacyCategoryRedirects } from "./src/lib/legacy-redirects.ts";

const preview = siteConfig.preview;
const blockSearchBots = siteConfig.blockSearchBots ?? preview;
const base = preview ? siteConfig.previewBase : siteConfig.productionBase;

// Astro does not prepend `base` to redirect destinations, so do it here (no-op in production).
const withBase = (path) => (base ? `${base.replace(/\/$/, "")}${path}` : path);
const redirects = {
  ...Object.fromEntries(
    Object.entries(legacyCategoryRedirects).map(([from, to]) => [from, withBase(to)])
  ),
  // The submission form briefly lived under /awesome/submit; keep those links working.
  "/awesome/submit": withBase("/submit/"),
  "/awesome/submit/status/[token]": withBase("/submit/status/[token]"),
};

// SSR: pages read clouds/profiles/watchlist from Turso at request time (src/lib/data/).
// `mode: "middleware"` exports a handler that the production server wraps.
export default defineConfig({
  output: "server",
  adapter: node({ mode: "middleware", bodySizeLimit: 64 * 1024 }),
  site: preview ? siteConfig.previewSite : siteConfig.productionSite,
  base,
  trailingSlash: "ignore",
  redirects,
  integrations: [mdx()],
  build: {
    format: "directory",
  },
  vite: {
    plugins: [tailwindcss()],
    ssr: {
      // Native libSQL client (`file:` URLs, dev/tests only) stays a runtime import and is
      // never bundled; production only loads `@libsql/client/web` (see src/lib/db.ts).
      external: ["@libsql/client", "libsql"],
    },
    define: {
      __SITE_PREVIEW__: JSON.stringify(preview),
      __SITE_BLOCK_BOTS__: JSON.stringify(blockSearchBots),
    },
  },
});
