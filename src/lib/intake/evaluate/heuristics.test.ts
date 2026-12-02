import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Criterion } from "../criteria";
import { getText, parseHtml } from "./html";
import { checkPricing, checkSelfService, checkSla, extractCompanyName } from "./heuristics";

interface Case {
  url: string;
  html: string;
  pages: Record<string, string>;
  heads: string[];
  expected: { criteria: Criterion[]; company_name: string };
}

// Recorded from the Python heuristics by scripts/record_eval_fixtures.py.
const DIR = join(process.cwd(), "tests/fixtures/eval");
const cases = readdirSync(DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => ({
    name: f.replace(/\.json$/, ""),
    c: JSON.parse(readFileSync(join(DIR, f), "utf8")) as Case,
  }));

const norm = (u: string) => new URL(u).toString();

function depsFor(c: Case) {
  const pages = new Map(Object.entries(c.pages).map(([u, html]) => [norm(u), html]));
  const heads = new Set(c.heads.map(norm));
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (init?.method === "HEAD") return new Response(null, { status: heads.has(url) ? 200 : 404 });
    const html = pages.get(url);
    return html !== undefined ? new Response(html) : new Response("not found", { status: 404 });
  });
  return { fetchImpl, lookup: async () => ["8.8.8.8"] };
}

describe("heuristics replay the Python results", () => {
  it("has the recorded cases", () => {
    expect(cases.length).toBeGreaterThanOrEqual(13);
  });
  it.each(cases)("$name", async ({ c }) => {
    const page = {
      html: c.html,
      text: getText(parseHtml(c.html)),
      finalUrl: c.url,
      source: "direct" as const,
    };
    const deps = depsFor(c);
    const criteria = [
      await checkPricing(page, deps),
      await checkSelfService(page, deps),
      await checkSla(page, deps),
    ];
    expect(criteria).toEqual(c.expected.criteria);
    expect(extractCompanyName(c.url, page)).toBe(c.expected.company_name);
  });
});

describe("extractCompanyName without a page", () => {
  it("falls back to the title-cased first label of the domain", () => {
    expect(extractCompanyName("https://www.acme.example/x", null)).toBe("Acme");
    expect(extractCompanyName("https://gpu4you-cloud.example/", null)).toBe("Gpu4You-Cloud");
  });
});
