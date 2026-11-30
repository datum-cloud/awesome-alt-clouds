import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// compute/server.js serves dist/client static files BEFORE the Astro middleware, so a
// prerendered admin page would be served without authentication.
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

describe("admin routes are never prerendered", () => {
  const roots = ["src/pages/awesome", "src/pages/api/awesome"];
  const routes = roots
    .flatMap((r) => files(join(process.cwd(), r)))
    .filter((f) => /\.(astro|ts)$/.test(f));

  it("finds the admin routes", () => {
    expect(routes.length).toBeGreaterThan(5);
  });
  it.each(routes)("%s exports prerender = false", (file) => {
    expect(readFileSync(file, "utf8")).toMatch(/export\s+const\s+prerender\s*=\s*false\b/);
  });
});
