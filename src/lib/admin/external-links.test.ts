import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A maintainer opens these while reviewing: the console must stay where it is.
describe("external links in the admin review pages", () => {
  it.each([
    "src/pages/admin/submissions/[id].astro",
    "src/pages/admin/graduations/[id].astro",
    "src/pages/admin/watchlist.astro",
  ])("%s opens them in a new tab", (file) => {
    const src = readFileSync(file, "utf8");
    // Every literal anchor whose href is data (not an `asset(...)` console path).
    const external = src.match(/<a [^>]*href=\{(?!asset\()[^>]*>/g) ?? [];
    expect(external.length).toBeGreaterThan(0);
    for (const a of external) {
      expect(a).toContain('target="_blank"');
      expect(a).toContain('rel="noopener noreferrer nofollow"');
    }
  });

  it.each(["submissions", "graduations"])("%s report links open in a new tab", (kind) => {
    const src = readFileSync(`src/pages/admin/${kind}/[id].astro`, "utf8");
    expect(src).toContain("newTab: true");
  });
});
