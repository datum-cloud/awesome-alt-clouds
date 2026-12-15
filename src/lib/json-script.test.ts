import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jsonForScript } from "./json-script";

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("jsonForScript", () => {
  const hostile = {
    tagline: '</script><img src=x onerror="alert(1)">',
    amp: "a & b <!-- c -->",
    separators: "line\u2028para\u2029end",
  };

  it("leaves no character that can end or confuse a script element", () => {
    const out = jsonForScript(hostile);
    expect(out).not.toMatch(/[<>&\u2028\u2029]/);
    expect(out).toContain("\\u003c/script\\u003e");
  });

  it("parses back to the same value", () => {
    expect(JSON.parse(jsonForScript(hostile))).toEqual(hostile);
    expect(JSON.parse(jsonForScript([1, "x", null]))).toEqual([1, "x", null]);
  });
});

describe("JSON inside <script> always goes through jsonForScript", () => {
  it("no set:html={JSON.stringify(...)} under src", () => {
    const offenders = walk(join(process.cwd(), "src"))
      .filter((p) => p.endsWith(".astro"))
      .filter((p) => /set:html=\{\s*JSON\.stringify\(/.test(readFileSync(p, "utf8")));
    expect(offenders).toEqual([]);
  });
});
