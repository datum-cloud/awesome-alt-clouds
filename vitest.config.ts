import { defineConfig } from "vitest/config";

export default defineConfig({
  // Mirrors astro.config.mjs vite.define (production profile) so src/lib/site.ts loads.
  define: {
    __SITE_PREVIEW__: "false",
    __SITE_BLOCK_BOTS__: "false",
  },
  test: {
    include: ["src/**/*.test.ts", "compute/**/*.test.js"],
    environment: "node",
  },
});
