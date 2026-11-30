import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Astro turns every file under src/pages whose name does not start with `_` or `.` into a
// route, so a test file there is served (and bundled) as an endpoint.
export function testFilesIn(names: string[]): string[] {
  return names.filter((n) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(n) || /\.(test|spec)\./.test(n));
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("no test files under src/pages", () => {
  it("scanner flags test/spec files of any extension", () => {
    expect(
      testFilesIn([
        "a.test.ts",
        "b.spec.mjs",
        "c.test.tsx",
        "d.test.mts",
        "e.test.js",
        "x.ts",
        "y.astro",
      ])
    ).toEqual(["a.test.ts", "b.spec.mjs", "c.test.tsx", "d.test.mts", "e.test.js"]);
  });
  it("src/pages has none", () => {
    expect(testFilesIn(walk(join(process.cwd(), "src/pages")))).toEqual([]);
  });
});
