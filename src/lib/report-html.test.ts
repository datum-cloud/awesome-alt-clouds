import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REPORT_CLASS, renderReportHtml } from "./report-html";

const md = `### Aethir

**URL:** https://aethir.com/
**Score:** 3/3 :green_circle: Ready to Merge

| Criteria | Status | Evidence |
|----------|--------|----------|
| Transparent Public Pricing | :white_check_mark: | Pricing information found |
| Production Indicators | :x: | No SLA |
| Usage-based Self-Service | :grey_question: | ? |

**AI-Generated Entry:**
- **Name:** Aethir

:white_check_mark: Will be included in PR
:warning: Will be included in PR but **requires manual verification** of criteria
`;

describe("renderReportHtml (the evaluation report in the admin console)", () => {
  const html = renderReportHtml(md);

  it("turns the GitHub emoji shortcodes into emoji", () => {
    expect(html).not.toMatch(/:[a-z_]+:/);
    for (const e of ["🟢", "✅", "❌", "❔", "⚠️"]) expect(html).toContain(e);
  });

  it("drops the pull-request wording of the old pipeline", () => {
    expect(html).not.toContain("Will be included in PR");
    expect(html).not.toContain("Ready to Merge");
    expect(html).toContain("Meets the inclusion criteria");
    expect(html).not.toContain("Qualifies");
  });

  it("puts the score on its own line", () => {
    expect(html).toMatch(/<br\s*\/?>\s*<strong>Score:<\/strong>/);
  });

  it("opens links in a new tab only when asked", () => {
    const link = "[site](https://example.com/)";
    expect(renderReportHtml(link)).not.toContain("target=");
    expect(renderReportHtml(link, { newTab: true })).toContain(
      '<a target="_blank" rel="noopener noreferrer nofollow" href="https://example.com/"'
    );
  });

  it("every page that shows a report renders it with this, inside the table-taming wrapper", () => {
    expect(REPORT_CLASS).toContain("table-fixed");
    expect(REPORT_CLASS).toContain("[overflow-wrap:anywhere]");
    for (const f of [
      "src/pages/admin/submissions/[id].astro",
      "src/pages/admin/graduations/[id].astro",
      "src/pages/submit/status/[token].astro",
      "src/pages/graduate/status/[token].astro",
    ]) {
      const src = readFileSync(f, "utf8");
      expect(src).toContain("renderReportHtml(");
      expect(src).toContain("REPORT_CLASS");
    }
  });
});

describe("old reports", () => {
  // Every emoji shortcode the pipeline has ever written (git history of scripts/ and the
  // evaluator), so reports stored before this change render too.
  it.each([
    ["white_check_mark", "✅"],
    ["x", "❌"],
    ["grey_question", "❔"],
    ["warning", "⚠️"],
    ["mag", "🔍"],
    ["rocket", "🚀"],
    ["green_circle", "🟢"],
    ["yellow_circle", "🟡"],
    ["orange_circle", "🟠"],
    ["red_circle", "🔴"],
  ])(":%s: renders as an emoji", (code, emoji) => {
    const html = renderReportHtml(`Result :${code}: done`);
    expect(html).toContain(emoji);
    expect(html).not.toContain(`:${code}:`);
  });

  it("leaves anything else that looks like a shortcode alone (IPv6, unknown codes)", () => {
    const html = renderReportHtml("Resolves to 64:ff9b::1 and ::ffff:10.0.0.1 :unknown_code:");
    expect(html).toContain("64:ff9b::1");
    expect(html).toContain("::ffff:10.0.0.1");
    expect(html).toContain(":unknown_code:");
  });
});
